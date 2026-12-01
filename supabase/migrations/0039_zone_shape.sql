-- ============================================================================
-- 0039 — Forma de una zona.
--
-- Una zona es un rectángulo por defecto. Con `shape` se puede cerrar con otra forma (un triángulo, una L, una esquina
-- cortada...): es la lista de vértices del contorno, en fracciones de la zona (0 a 1), ej. [[0,0],[1,0],[0,1]].
-- null = rectángulo completo.
-- ============================================================================

alter table public.zones add column if not exists shape jsonb
  check (shape is null or (jsonb_typeof(shape) = 'array' and jsonb_array_length(shape) between 3 and 24));
