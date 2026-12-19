-- ============================================================
-- Confirmación de cirugías por WhatsApp (canal de salida, flujo 3)
-- ============================================================
-- El comercial reenvía al agente la orden de una cirugía (texto, foto o PDF) y
-- el agente le escribe al médico desde el número del comercial para que acepte
-- el material. La respuesta del médico es la evidencia que queda guardada.
--
-- Aplicar ANTES de desplegar el código: el panel guarda las columnas nuevas.
-- Ningún dato de cliente va aquí (plantilla e imagen se cargan en la fila).

-- ─── CONFIGURACIÓN DEL CANAL ──────────────────────────────
alter table public.tenant_outbound_channels
  add column if not exists surgeries_enabled boolean not null default false,
  add column if not exists surgery_template_name text,
  add column if not exists surgery_template_lang text not null default 'es',
  -- Variables del cuerpo, en orden: doctor | patient | material | institution |
  -- surgery_date | sender_label. La plantilla lleva dos botones de respuesta
  -- rápida: índice 0 = confirma, índice 1 = tiene una pregunta.
  add column if not exists surgery_template_params jsonb not null default '["doctor", "patient", "material"]'::jsonb,
  -- Solo si la plantilla se aprobó con encabezado de imagen. URL pública.
  add column if not exists surgery_image_url text;

-- ─── CIRUGÍAS ─────────────────────────────────────────────
-- Del paciente se guarda SOLO el nombre: nunca documento, teléfono ni diagnóstico.
-- status:
--   sending    creada justo antes de enviar (el botón ya se puede reconocer)
--   sent       Kapso aceptó el envío; falta la respuesta del médico
--   replied    el médico escribió en el chat (no se guarda el texto)
--   question   el médico tocó "tengo una pregunta"
--   confirmed  el médico aceptó (estado final)
--   failed     no salió o WhatsApp reportó que no se entregó
create table if not exists public.wa_surgery_confirmations (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references public.tenants(id) on delete cascade,

  contact_id text not null,
  doctor_name text not null,
  phone text not null,
  patient_name text not null,
  material text not null,
  institution text,
  surgery_date date,

  status text not null default 'sending',
  -- sandbox | live
  mode text not null,
  template_name text,
  wamid text,
  error text,

  -- Evidencia de la aceptación: button = el médico tocó el botón;
  -- manual = el comercial registró una respuesta escrita en el chat.
  response_source text,
  response_wamid text,
  responded_at timestamptz,
  confirmed_by text,
  -- La aceptación quedó aquí, pero la nota de HubSpot no se pudo crear.
  hubspot_error text,

  -- Número (del agente) que pidió el envío; recibe los avisos.
  requested_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint wa_surgery_status_check
    check (status in ('sending', 'sent', 'replied', 'question', 'confirmed', 'failed')),
  constraint wa_surgery_source_check
    check (response_source is null or response_source in ('button', 'manual'))
);

create index if not exists idx_wa_surgery_tenant
  on public.wa_surgery_confirmations(tenant_id, created_at desc);
create index if not exists idx_wa_surgery_phone
  on public.wa_surgery_confirmations(tenant_id, phone, created_at desc);
create index if not exists idx_wa_surgery_wamid
  on public.wa_surgery_confirmations(wamid)
  where wamid is not null;

alter table public.wa_surgery_confirmations enable row level security;

create or replace trigger wa_surgery_confirmations_updated_at before update on public.wa_surgery_confirmations
  for each row execute function update_updated_at();

-- ─── ENVÍOS ───────────────────────────────────────────────
alter table public.wa_outbound_messages drop constraint if exists wa_outbound_kind_check;
alter table public.wa_outbound_messages
  add constraint wa_outbound_kind_check check (kind in ('followup', 'virtual_visit', 'surgery'));
