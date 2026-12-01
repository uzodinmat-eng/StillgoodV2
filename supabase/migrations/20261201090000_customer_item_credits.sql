-- Credit unavailable paid items to the customer wallet.
--
-- The credit and the store hold change happen in the same database
-- transaction as the item decision. This makes the wallet immediately usable
-- for a later order and keeps repeated availability toggles idempotent.

create or replace function public.decide_store_order_item(
  p_order_id text, p_store_id text, p_product_id text, p_available boolean
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_item public.order_items%rowtype;
  v_amount integer;
  v_old text;
  v_new text := case when p_available then 'available' else 'unavailable' end;
  v_finalized timestamptz := now();
  v_hold integer := 0;
  v_target integer;
  v_delta integer;
  v_kind text;
  v_txn text;
  v_customer_id text;
  v_wallet_balance integer;
begin
  select * into v_item
  from public.order_items
  where order_id = p_order_id
    and store_id = p_store_id
    and product_id = p_product_id
  for update;
  if not found then raise exception 'Order item not found for this store'; end if;
  if v_item.fulfillment_status = 'picked_up' then
    raise exception 'Picked-up items cannot be changed';
  end if;
  if exists (
    select 1
    from public.store_fulfillments sf
    where sf.order_id = p_order_id
      and sf.store_id = p_store_id
      and sf.status = 'picked_up'
  ) then
    raise exception 'This order has been picked up and is locked';
  end if;

  v_old := v_item.fulfillment_status;
  if v_old = v_new then return; end if;
  v_amount := v_item.price * v_item.quantity;

  select customer_id
    into v_customer_id
  from public.orders
  where id = p_order_id
  for update;

  update public.order_items
  set fulfillment_status = v_new,
      refunded_at = null,
      decided_at = v_finalized
  where id = v_item.id;

  if v_new = 'available' then
    delete from public.manual_item_refunds
    where order_item_id = v_item.id
      and status = 'pending';
  end if;

  select coalesce(sum(amount), 0)::integer
    into v_hold
  from public.ledger_entries
  where wallet_id = 'wallet_store_pending_' || p_store_id
    and ref_id = v_item.id
    and ref_type = 'order_item'
    and kind in ('confirmed_hold', 'item_refund_reversal', 'confirmed_hold_reversal');

  v_target := case when v_new = 'available' then v_amount else 0 end;
  v_delta := v_target - v_hold;
  if v_delta <> 0 then
    v_kind := case
      when v_new = 'unavailable' then 'confirmed_hold_reversal'
      when v_old = 'unavailable' then 'item_refund_reversal'
      else 'confirmed_hold'
    end;
    v_txn := 'txn_hold_' || v_item.id || '_' ||
      (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text;
    insert into public.ledger_entries
      (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values
      (
        v_txn,
        'wallet_store_pending_' || p_store_id,
        v_delta,
        v_kind,
        'order_item',
        v_item.id,
        case
          when v_new = 'available' then 'Store confirmed item available'
          else 'Confirmed item later marked unavailable'
        end
      ),
      (
        v_txn,
        'wallet_platform',
        -v_delta,
        v_kind,
        'order_item',
        v_item.id,
        case
          when v_new = 'available' then 'Store confirmed item available'
          else 'Confirmed item later marked unavailable'
        end
      )
      on conflict (txn_id, wallet_id, kind) do nothing;
  end if;

  -- A paid customer order receives a reusable wallet credit instead of a
  -- manual Paystack refund. The customer row lock prevents concurrent
  -- decisions from losing a balance update.
  if v_new = 'unavailable' and v_customer_id is not null then
    select wallet_balance
      into v_wallet_balance
    from public.customers
    where id = v_customer_id
    for update;
    if not found then raise exception 'Customer not found for this order'; end if;

    update public.customers
    set wallet_balance = wallet_balance + v_amount,
        updated_at = now()
    where id = v_customer_id;

    insert into public.wallets (id, owner_type, owner_id)
    values ('wallet_customer_' || v_customer_id, 'customer', v_customer_id)
    on conflict (id) do nothing;

    v_txn := 'txn_customer_item_credit_' || v_item.id || '_' ||
      (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text;
    insert into public.ledger_entries
      (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values
      (
        v_txn,
        'wallet_customer_' || v_customer_id,
        v_amount,
        'item_credit',
        'order_item',
        v_item.id,
        'Credit for unavailable order item'
      ),
      (
        v_txn,
        'wallet_platform',
        -v_amount,
        'item_credit',
        'order_item',
        v_item.id,
        'Credit for unavailable order item'
      )
      on conflict (txn_id, wallet_id, kind) do nothing;
  elsif v_new = 'available'
    and v_old = 'unavailable'
    and v_customer_id is not null then
    select wallet_balance
      into v_wallet_balance
    from public.customers
    where id = v_customer_id
    for update;
    if not found then raise exception 'Customer not found for this order'; end if;
    if v_wallet_balance < v_amount then
      raise exception 'This item credit has already been spent and cannot be reversed';
    end if;

    update public.customers
    set wallet_balance = wallet_balance - v_amount,
        updated_at = now()
    where id = v_customer_id;

    v_txn := 'txn_customer_item_credit_reversal_' || v_item.id || '_' ||
      (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text;
    insert into public.ledger_entries
      (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
    values
      (
        v_txn,
        'wallet_customer_' || v_customer_id,
        -v_amount,
        'item_credit_reversal',
        'order_item',
        v_item.id,
        'Reversed unavailable item credit'
      ),
      (
        v_txn,
        'wallet_platform',
        v_amount,
        'item_credit_reversal',
        'order_item',
        v_item.id,
        'Reversed unavailable item credit'
      )
      on conflict (txn_id, wallet_id, kind) do nothing;
  end if;

  if exists (
    select 1
    from public.order_items oi
    where oi.order_id = p_order_id
      and oi.store_id = p_store_id
      and oi.fulfillment_status = 'available'
  )
  and not exists (
    select 1
    from public.orders o
    where o.id = p_order_id
      and o.status = 'cancelled'
  ) then
    update public.store_fulfillments sf
    set status = 'ready_for_pickup',
        confirmed_at = v_finalized,
        updated_at = v_finalized
    where sf.order_id = p_order_id
      and sf.store_id = p_store_id
      and not exists (
        select 1
        from public.order_items x
        where x.order_id = p_order_id
          and x.store_id = p_store_id
          and x.fulfillment_status = 'pending'
      );
    update public.orders
    set status = case
      when not exists (
        select 1
        from public.order_items x
        where x.order_id = p_order_id
          and x.fulfillment_status = 'pending'
      ) then 'confirmed'
      else 'awaiting_store_confirmation'
    end,
    updated_at = v_finalized
    where id = p_order_id
      and status in ('paid', 'awaiting_store_confirmation', 'confirmed');
  else
    update public.store_fulfillments
    set status = 'cancelled',
        updated_at = v_finalized
    where order_id = p_order_id
      and store_id = p_store_id
      and status <> 'picked_up';
    update public.orders
    set status = 'cancelled',
        updated_at = v_finalized
    where id = p_order_id
      and status in ('paid', 'awaiting_store_confirmation', 'confirmed');
  end if;
end; $$;

-- New account-based orders are credited above. Keep the old manual refund
-- fallback for legacy guest orders that have no customer_id.
create or replace function public.complete_store_pickup(
  p_order_id text, p_store_id text, p_pickup_code text
) returns table (order_id text, picked_up_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_fulfillment public.store_fulfillments%rowtype;
  v_picked_at timestamptz := now();
  v_total integer;
  v_customer_id text;
  v_item record;
begin
  select * into v_fulfillment
  from public.store_fulfillments
  where store_fulfillments.order_id = p_order_id
    and store_fulfillments.store_id = p_store_id
  for update;
  if not found then raise exception 'Order not found for this store'; end if;
  if v_fulfillment.status <> 'ready_for_pickup' then
    raise exception 'Store must confirm item availability before pickup';
  end if;
  if v_fulfillment.pickup_code <> trim(p_pickup_code) then
    raise exception 'Invalid pickup code';
  end if;

  select customer_id into v_customer_id
  from public.orders
  where id = p_order_id;
  select coalesce(sum(oi.price * oi.quantity), 0)
    into v_total
  from public.order_items oi
  where oi.order_id = p_order_id
    and oi.store_id = p_store_id
    and oi.fulfillment_status = 'available';

  for v_item in
    select oi.id, oi.product_id, oi.product_name, oi.quantity, oi.price,
           oi.fulfillment_status, oi.decided_at
    from public.order_items oi
    where oi.order_id = p_order_id
      and oi.store_id = p_store_id
  loop
    if v_item.fulfillment_status = 'available' then
      update public.products
      set stock_quantity = stock_quantity - v_item.quantity,
          updated_at = v_picked_at
      where id = v_item.product_id
        and store_id = p_store_id
        and stock_quantity >= v_item.quantity;
      if not found then raise exception 'Insufficient stock for pickup item'; end if;
      update public.order_items
      set fulfillment_status = 'picked_up'
      where id = v_item.id;
    elsif v_item.fulfillment_status = 'unavailable'
      and v_customer_id is null then
      insert into public.manual_item_refunds (
        id, order_id, order_item_id, customer_id, product_name, quantity, amount,
        bank_code, bank_name, account_number, account_name, resolved_account_name,
        unavailable_at, pickup_finalized_at
      )
      select
        'mir_' || v_item.id, p_order_id, v_item.id, c.id, v_item.product_name,
        v_item.quantity, v_item.price * v_item.quantity, c.bank_code, c.bank_name,
        c.bank_account_number, c.bank_account_name, c.bank_resolved_account_name,
        coalesce(v_item.decided_at, v_picked_at), v_picked_at
      from public.customers c
      where c.id = v_customer_id
        and c.bank_verified = true
      on conflict (order_item_id) do nothing;
    end if;
  end loop;

  insert into public.ledger_entries
    (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
  values
    (
      'txn_payout_release_' || p_order_id || '_' || p_store_id,
      'wallet_store_pending_' || p_store_id,
      -v_total,
      'payout_release',
      'order',
      p_order_id,
      'Verified pickup released store payout'
    ),
    (
      'txn_payout_release_' || p_order_id || '_' || p_store_id,
      'wallet_store_available_' || p_store_id,
      v_total,
      'payout_release',
      'order',
      p_order_id,
      'Verified pickup released store payout'
    )
    on conflict (txn_id, wallet_id, kind) do nothing;

  update public.store_fulfillments
  set status = 'picked_up',
      picked_up_at = v_picked_at,
      payout_released_at = v_picked_at,
      updated_at = v_picked_at
  where id = v_fulfillment.id;
  if not exists (
    select 1
    from public.store_fulfillments sf
    where sf.order_id = p_order_id
      and sf.status <> 'picked_up'
  ) then
    update public.orders
    set status = 'picked_up',
        picked_up_at = v_picked_at,
        updated_at = v_picked_at
    where id = p_order_id;
  end if;
  return query select p_order_id, v_picked_at;
end; $$;

-- Allows a customer to spend enough wallet credit to cover an entire order.
-- The balance debit, payment record, ledger entries, and order state change
-- are one transaction, so a retry cannot spend the same credit twice.
create or replace function public.complete_wallet_order_payment(
  p_order_id text,
  p_payment_id text,
  p_gateway_ref text,
  p_amount integer
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_balance integer;
  v_txn text := 'txn_wallet_order_' || p_order_id;
begin
  select * into v_order
  from public.orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Order not found'; end if;
  if v_order.status <> 'pending_payment' then
    if exists (
      select 1
      from public.order_payments
      where id = p_payment_id
        and status = 'success'
    ) then
      return;
    end if;
    raise exception 'Order is no longer awaiting payment';
  end if;
  if v_order.customer_id is null then raise exception 'A signed-in customer is required'; end if;
  if p_amount <> v_order.total then raise exception 'Wallet amount does not match order total'; end if;

  select wallet_balance into v_balance
  from public.customers
  where id = v_order.customer_id
  for update;
  if not found then raise exception 'Customer not found'; end if;
  if v_balance < p_amount then raise exception 'Wallet credit is not enough for this order'; end if;

  update public.customers
  set wallet_balance = wallet_balance - p_amount,
      updated_at = now()
  where id = v_order.customer_id;

  insert into public.wallets (id, owner_type, owner_id)
  values ('wallet_customer_' || v_order.customer_id, 'customer', v_order.customer_id)
  on conflict (id) do nothing;

  insert into public.order_payments
    (id, order_id, kind, amount, wallet_applied, gateway, gateway_ref, status, paid_at)
  values
    (p_payment_id, p_order_id, 'initial', p_amount, p_amount, 'wallet', p_gateway_ref, 'success', now())
  on conflict (id) do nothing;

  insert into public.ledger_entries
    (txn_id, wallet_id, amount, kind, ref_type, ref_id, note)
  values
    (
      v_txn,
      'wallet_customer_' || v_order.customer_id,
      -p_amount,
      'wallet_order_payment',
      'order_payment',
      p_payment_id,
      'Customer wallet used for order'
    ),
    (
      v_txn,
      'wallet_platform',
      p_amount,
      'wallet_order_payment',
      'order_payment',
      p_payment_id,
      'Customer wallet used for order'
    )
    on conflict (txn_id, wallet_id, kind) do nothing;

  update public.orders
  set status = 'awaiting_store_confirmation',
      payment_reference = p_gateway_ref,
      updated_at = now()
  where id = p_order_id;
end; $$;
