-- Local test/demo schema for pg-risk-agent (safe to re-run in a disposable database).
DROP TABLE IF EXISTS public.order_items, public.sessions, public.orders, public.customers, public.feature_flags CASCADE;

CREATE TABLE public.customers (
  id bigserial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.orders (
  id bigserial PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES public.customers(id),
  status text NOT NULL DEFAULT 'pending',
  total_cents bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  notes text
);
CREATE INDEX orders_customer_id_idx ON public.orders (customer_id);
CREATE INDEX orders_created_at_idx ON public.orders (created_at);

CREATE TABLE public.order_items (
  id bigserial PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES public.orders(id),
  product_id bigint NOT NULL,
  quantity integer NOT NULL DEFAULT 1
);
CREATE INDEX order_items_order_id_idx ON public.order_items (order_id);
CREATE INDEX order_items_product_id_idx ON public.order_items (product_id);

CREATE TABLE public.feature_flags (
  id serial PRIMARY KEY,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT false
);

CREATE TABLE public.sessions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL,
  customer_id bigint,
  expires_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx ON public.sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON public.sessions (expires_at);
CREATE INDEX sessions_customer_id_idx ON public.sessions (customer_id);

INSERT INTO public.customers (email, name)
SELECT 'customer' || i || '@example.test', 'Customer ' || i FROM generate_series(1, 5000) AS i;

INSERT INTO public.orders (customer_id, status, total_cents, created_at, notes)
SELECT (i % 5000) + 1,
       CASE WHEN i % 5 = 0 THEN 'pending' ELSE 'paid' END,
       (i * 37) % 10000,
       now() - (i || ' seconds')::interval,
       repeat('x', 20)
FROM generate_series(1, 120000) AS i;

INSERT INTO public.order_items (order_id, product_id, quantity)
SELECT (i % 120000) + 1, (i % 500) + 1, (i % 4) + 1 FROM generate_series(1, 15000) AS i;

INSERT INTO public.feature_flags (name, enabled)
SELECT 'flag_' || i, i % 2 = 0 FROM generate_series(1, 420) AS i;

INSERT INTO public.sessions (user_id, customer_id, expires_at)
SELECT i, (i % 5000) + 1, now() + interval '1 day' FROM generate_series(1, 1000) AS i;

ANALYZE public.customers;
ANALYZE public.orders;
ANALYZE public.order_items;
ANALYZE public.feature_flags;
ANALYZE public.sessions;
