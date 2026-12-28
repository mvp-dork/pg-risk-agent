-- Safe production migration sample
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'web';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_status_concurrent
  ON public.orders (status);

ALTER TABLE public.orders
  ADD CONSTRAINT orders_total_nonnegative CHECK (total_cents >= 0) NOT VALID;

ALTER TABLE public.orders
  VALIDATE CONSTRAINT orders_total_nonnegative;
