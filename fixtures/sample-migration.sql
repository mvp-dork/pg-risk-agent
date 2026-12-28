-- Risky production migration sample (for local demos; never run as-is)
ALTER TABLE public.orders
  ADD CONSTRAINT orders_total_check CHECK (total_cents >= 0);

CREATE INDEX idx_orders_status ON public.orders (status);

ALTER TABLE public.customers
  ADD CONSTRAINT customers_email_uniq UNIQUE (email);

ALTER TABLE public.orders
  ADD COLUMN risk_score numeric NOT NULL DEFAULT random();

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_customer_fk FOREIGN KEY (customer_id) REFERENCES public.customers (id);

ALTER TABLE public.order_items
  ALTER COLUMN quantity SET NOT NULL;
