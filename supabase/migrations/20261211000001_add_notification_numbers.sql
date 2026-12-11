-- Números que reciben el resumen diario y los avisos del canal de salida.
-- Vacío = solo el owner_number. Cada uno debe ser también el owner_number o
-- estar en authorized_numbers (si no, se ignora). Formato E.164 sin "+",
-- p.ej. '573001234567'.
alter table public.tenants
  add column if not exists notification_numbers text[] not null default '{}';
