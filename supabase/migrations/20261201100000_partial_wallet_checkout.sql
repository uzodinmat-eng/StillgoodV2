-- Reserve customer credit while a mixed wallet + Paystack checkout is open.
-- The reservation prevents concurrent orders from spending the same credit.

alter table public.customers
  add column if not exists wallet_reserved_balance integer not null default 0;

alter table public.order_payments
  add column if not exists wallet_reserved_at timestamptz,
  add column if not exists wallet_reservation_expires_at timestamptz;

create or replace function public.reserve_wallet_order_credit(
  p_order_id text, p_payment_id text, p_amount integer
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_payment public.order_payments%rowtype;
  v_balance integer;
begin
  select * into v_payment
  from public.order_payments
  where id = p_payment_id
    and order_id = p_order_id
  for update;
  if not found then raise exception 'Order payment not found'; end if;
  if v_payment.status <> 'pending' then raise exception 'Order payment is no longer pending'; end if;
  if p_amount <= 0 then return; end if;
  if v_payment.wallet_applied <> p_amount then
    raise exception 'Wallet reservation does not match payment';
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Order not found'; end if;
  if v_order.customer_id is null then raise exception 'A signed-in customer is required'; end if;

  select wallet_balance - wallet_reserved_balance
    into v_balance
  from public.customers
  where id = v_order.customer_id
  for update;
  if not found then raise exception 'Customer not found'; end if;
  if p_amount > v_balance then raise exception 'Stillgood credit is no longer available'; end if;

  update public.customers
  set wallet_reserved_balance = wallet_reserved_balance + p_amount,
      updated_at = now()
  where id = v_order.customer_id;

  update public.order_payments
  set wallet_reserved_at = now(),
      wallet_reservation_expires_at = now() + interval '30 minutes',
      updated_at = now()
  where id = p_payment_id;
end; $$;

create or replace function public.release_wallet_order_credit(
  p_payment_id text
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_payment public.order_payments%rowtype;
  v_customer_id text;
begin
  select * into v_payment
  from public.order_payments
  where id = p_payment_id
  for update;
  if not found then return; end if;

  if v_payment.status = 'pending'
    and v_payment.wallet_reserved_at is not null
    and v_payment.wallet_applied > 0 then
    select customer_id into v_customer_id
    from public.orders
    where id = v_payment.order_id
    for update;
    if v_customer_id is not null then
      update public.customers
      set wallet_reserved_balance = greatest(0, wallet_reserved_balance - v_payment.wallet_applied),
          updated_at = now()
      where id = v_customer_id;
    end if;
  end if;

  update public.order_payments
  set status = case when status = 'pending' then 'failed' else status end,
      wallet_reserved_at = null,
      wallet_reservation_expires_at = null,
      updated_at = now()
  where id = p_payment_id;
end; $$;

create or replace function public.expire_wallet_order_reservation(
  p_order_id text
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_payment_id text;
begin
  select id into v_payment_id
  from public.order_payments
  where order_id = p_order_id
    and status = 'pending'
    and wallet_reservation_expires_at is not null
    and wallet_reservation_expires_at <= now()
  order by created_at desc
  limit 1;
  if v_payment_id is not null then
    perform public.release_wallet_order_credit(v_payment_id);
  end if;
end; $$;

-- Full-wallet orders use the same reservation lifecycle as partial orders.
create or replace function public.complete_wallet_order_payment(
  p_order_id text,
  p_payment_id text,
  p_gateway_ref text,
  p_amount integer
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_payment public.order_payments%rowtype;
  v_txn text := 'txn_wallet_order_' || p_order_id;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  select * into v_payment from public.order_payments where id = p_payment_id for update;
  if not found then raise exception 'Order payment not found'; end if;
  if v_payment.status = 'success' then return; end if;
  if v_payment.status <> 'pending' then raise exception 'Order payment is no longer pending'; end if;
  if v_order.status <> 'pending_payment' then raise exception 'Order is no longer awaiting payment'; end if;
  if v_order.customer_id is null then raise exception 'A signed-in customer is required'; end if;
  if p_amount <> v_order.total or v_payment.wallet_applied <> p_amount or v_payment.amount <> 0 then
    raise exception 'Wallet amount does not match order total';
  end if;
  if v_payment.wallet_reserved_at is null then raise exception 'Wallet credit was not reserved'; end if;

  update public.customers
  set wallet_balance = wallet_balance - p_amount,
      wallet_reserved_balance = greatest(0, wallet_reserved_balance - p_amount),
      updated_at = now()
  where id = v_order.customer_id
    and wallet_reserved_balance >= p_amount;
  if not found then raise exception 'Reserved wallet credit is no longer available'; end if;

  insert into public.wallets (id, owner_type, owner_id)
  values ('wallet_customer_' || v_order.customer_id, 'customer', v_order.customer_id)
  on conflict (id) do nothing;

  insert into public.ledger_entries
    (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
  values
    (v_txn, 'wallet_customer_' || v_order.customer_id, -p_amount,
     'wallet_order_payment', 'order_payment', p_payment_id, 'Customer wallet used for order'),
    (v_txn, 'wallet_platform', p_amount,
     'wallet_order_payment', 'order_payment', p_payment_id, 'Customer wallet used for order')
    on conflict (txn_id, wallet_id, kind) do nothing;

  update public.order_payments
  set status = 'success',
      gateway = 'wallet',
      gateway_ref = p_gateway_ref,
      paid_at = now(),
      wallet_reserved_at = null,
      wallet_reservation_expires_at = null,
      updated_at = now()
  where id = p_payment_id;
  update public.orders
  set status = 'awaiting_store_confirmation',
      payment_reference = p_gateway_ref,
      updated_at = now()
  where id = p_order_id;
end; $$;

-- Paystack confirms only the remaining amount. The platform receives both the
-- wallet leg and the Paystack leg, while the order remains valued at its full
-- total for store settlement.
create or replace function public.settle_paystack_order_payment(
  p_gateway_ref text, p_amount integer
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_payment public.order_payments%rowtype;
  v_order public.orders%rowtype;
  v_wallet_txn text;
  v_paystack_txn text := 'txn_paystack_' || p_gateway_ref;
begin
  select * into v_payment
  from public.order_payments
  where gateway_ref = p_gateway_ref
  for update;
  if not found then raise exception 'Paystack payment not found'; end if;
  if v_payment.status = 'success' then return; end if;
  if v_payment.status <> 'pending' then raise exception 'Paystack payment is no longer pending'; end if;
  if v_payment.amount <> p_amount then raise exception 'Paystack amount does not match order payment'; end if;

  select * into v_order from public.orders where id = v_payment.order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if v_order.customer_id is null and v_payment.wallet_applied > 0 then
    raise exception 'A signed-in customer is required for wallet credit';
  end if;

  if v_payment.wallet_applied > 0 then
    if v_payment.wallet_reserved_at is null then raise exception 'Wallet credit was not reserved'; end if;
    update public.customers
    set wallet_balance = wallet_balance - v_payment.wallet_applied,
        wallet_reserved_balance = greatest(0, wallet_reserved_balance - v_payment.wallet_applied),
        updated_at = now()
    where id = v_order.customer_id
      and wallet_reserved_balance >= v_payment.wallet_applied;
    if not found then raise exception 'Reserved wallet credit is no longer available'; end if;

    insert into public.wallets (id, owner_type, owner_id)
    values ('wallet_customer_' || v_order.customer_id, 'customer', v_order.customer_id)
    on conflict (id) do nothing;
    v_wallet_txn := 'txn_wallet_order_' || v_order.id;
    insert into public.ledger_entries
      (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values
      (v_wallet_txn, 'wallet_customer_' || v_order.customer_id, -v_payment.wallet_applied,
       'wallet_order_payment', 'order_payment', v_payment.id, 'Customer credit used for order'),
      (v_wallet_txn, 'wallet_platform', v_payment.wallet_applied,
       'wallet_order_payment', 'order_payment', v_payment.id, 'Customer credit used for order')
      on conflict (txn_id, wallet_id, kind) do nothing;
  end if;

  insert into public.ledger_entries
    (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
  values
    (v_paystack_txn, 'wallet_gateway_paystack', -p_amount,
     'payment_in', 'order_payment', v_payment.id, 'Verified Paystack charge'),
    (v_paystack_txn, 'wallet_platform', p_amount,
     'payment_in', 'order_payment', v_payment.id, 'Verified Paystack charge')
    on conflict (txn_id, wallet_id, kind) do nothing;

  update public.order_payments
  set status = 'success',
      paid_at = now(),
      wallet_reserved_at = null,
      wallet_reservation_expires_at = null,
      updated_at = now()
  where id = v_payment.id;
  update public.orders
  set status = 'awaiting_store_confirmation',
      payment_reference = p_gateway_ref,
      updated_at = now()
  where id = v_order.id
    and status = 'pending_payment';
end; $$;

-- Keep the older bank-payout functions from treating reserved credit as
-- spendable.
create or replace function public.reserve_wallet_refund(p_refund_id text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v public.wallet_refund_requests%rowtype;
  v_balance integer;
begin
  select * into v from public.wallet_refund_requests where id = p_refund_id for update;
  if not found then raise exception 'Refund request not found'; end if;
  if v.status <> 'pending' then raise exception 'Refund request is no longer pending'; end if;
  select wallet_balance - wallet_reserved_balance into v_balance
  from public.customers where id = v.customer_id for update;
  if not found then raise exception 'Customer not found'; end if;
  if v.amount <= 0 or v.amount > v_balance then raise exception 'Refund exceeds wallet balance'; end if;
  update public.customers set wallet_balance = wallet_balance - v.amount, updated_at = now() where id = v.customer_id;
  insert into public.wallets (id, owner_type, owner_id)
    values ('wallet_customer_' || v.customer_id, 'customer', v.customer_id)
    on conflict (id) do nothing;
  insert into public.ledger_entries (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values ('txn_wallet_payout_' || p_refund_id, 'wallet_customer_' || v.customer_id, -v.amount, 'wallet_payout', 'wallet_refund', p_refund_id, 'Wallet bank payout reserved'),
           ('txn_wallet_payout_' || p_refund_id, 'wallet_platform', v.amount, 'wallet_payout', 'wallet_refund', p_refund_id, 'Wallet bank payout reserved')
    on conflict (txn_id, wallet_id, kind) do nothing;
  update public.wallet_refund_requests set updated_at = now() where id = p_refund_id;
end; $$;

create or replace function public.fulfill_wallet_refund(
  p_refund_id text, p_recipient_code text, p_transfer_code text
) returns void language plpgsql security definer set search_path = public as $$
declare
  v public.wallet_refund_requests%rowtype;
  v_balance integer;
begin
  select * into v from public.wallet_refund_requests where id = p_refund_id for update;
  if not found then raise exception 'Refund request not found'; end if;
  if v.status <> 'pending' then raise exception 'Refund request is no longer pending'; end if;
  select wallet_balance - wallet_reserved_balance into v_balance
  from public.customers where id = v.customer_id for update;
  if not found then raise exception 'Customer not found'; end if;
  if v.amount <= 0 or v.amount > v_balance then raise exception 'Refund exceeds wallet balance'; end if;
  update public.customers set wallet_balance = wallet_balance - v.amount, updated_at = now() where id = v.customer_id;
  insert into public.wallets (id, owner_type, owner_id)
    values ('wallet_customer_' || v.customer_id, 'customer', v.customer_id)
    on conflict (id) do nothing;
  insert into public.ledger_entries (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values ('txn_wallet_payout_' || p_refund_id, 'wallet_customer_' || v.customer_id, -v.amount, 'wallet_payout', 'wallet_refund', p_refund_id, 'Wallet bank payout'),
           ('txn_wallet_payout_' || p_refund_id, 'wallet_platform', v.amount, 'wallet_payout', 'wallet_refund', p_refund_id, 'Wallet bank payout')
    on conflict (txn_id, wallet_id, kind) do nothing;
  update public.wallet_refund_requests
    set status = 'fulfilled', paystack_recipient_code = p_recipient_code,
        paystack_transfer_code = p_transfer_code, decided_at = now(), updated_at = now()
  where id = p_refund_id;
end; $$;
