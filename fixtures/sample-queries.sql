SELECT id, total_cents
FROM public.orders
WHERE status = 'pending' AND total_cents > 5000;

SELECT id, status
FROM public.orders
WHERE id = 1001;

SELECT id, name
FROM public.feature_flags;
