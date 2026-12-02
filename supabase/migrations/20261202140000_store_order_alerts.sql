-- One row per store on a paid order. The first successful insert wins,
-- so the Paystack webhook and the customer's return page cannot both email.
create table if not exists public.store_order_alerts (
  order_id text not null references public.orders (id) on delete cascade,
  store_id text not null references public.stores (id) on delete cascade,
  sent_at timestamptz not null default now(),
  primary key (order_id, store_id)
);
