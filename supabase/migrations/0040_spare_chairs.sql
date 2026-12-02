-- ============================================================================
-- 0040 — Sillas de repuesto.
--
-- Cuando las mesas no alcanzan justo (5 personas en dos mesas de 2), se les agrega una silla de más. El restaurante
-- dice cuántas sillas de repuesto tiene (`spare_chairs`) y cada reserva anota cuántas lleva (`extra_chairs`), para no
-- prometer la misma silla a dos reservas que coinciden.
-- ============================================================================

alter table public.restaurants
  add column if not exists spare_chairs int not null default 4 check (spare_chairs between 0 and 50);

alter table public.reservations
  add column if not exists extra_chairs int not null default 0 check (extra_chairs between 0 and 50);
