-- ============================================================
-- Canal de salida de WhatsApp (número del comercial, por Kapso)
-- ============================================================
-- Segundo número por tenant, SOLO de salida hacia médicos y contactos: el
-- WhatsApp del comercial conectado por coexistencia a Kapso. El número del
-- agente (tenants.whatsapp_phone_id) no cambia. Lo que entra a este número
-- nunca llega al agente: el webhook /api/webhook/kapso-outbound solo
-- actualiza estados, registra bajas y guarda metadatos.
--
-- Dos flujos lo usan:
--   1. Seguimiento automático de propuesta (wa_followups + cron send-followups)
--   2. Visita virtual bajo demanda (wa_content_pieces + herramientas del agente)
--
-- Ningún dato de cliente va en esta migración: nombres de plantilla, textos,
-- números e IDs se cargan en las filas desde el panel o el SQL Editor.

-- ─── CANAL ────────────────────────────────────────────────
create table if not exists public.tenant_outbound_channels (
  tenant_id text primary key references public.tenants(id) on delete cascade,
  provider text not null default 'kapso',

  -- API key del proyecto de Kapso donde está el número (enmascarada en el panel).
  api_key text,
  phone_number_id text,
  -- Número visible en la vista previa ("sale desde …"), p. ej. +57 300 000 0000.
  display_phone text,
  -- Cómo se nombra al dueño del número en notas y mensajes ("desde el número de …").
  sender_label text,
  -- secret_key del webhook de Kapso (verifica X-Webhook-Signature). Enmascarado.
  webhook_secret text,

  -- Plantilla del seguimiento de propuesta.
  followup_template_name text,
  followup_template_lang text not null default 'es',
  -- Variables del cuerpo, en orden. Cada elemento es un token
  -- (first_name | company | sender_label) o {"name": "...", "value": "<token>"}
  -- para plantillas con parámetros con nombre.
  followup_template_params jsonb not null default '["first_name", "company"]'::jsonb,
  -- Índice (0, 1, …) del botón de respuesta rápida "no recibir más mensajes"
  -- en las plantillas, o null si no tienen. Z-Agent le pone un payload propio
  -- para reconocerlo en el webhook.
  opt_out_button_index integer,

  followups_enabled boolean not null default false,
  virtual_visits_enabled boolean not null default false,

  -- Destinatarios que nunca reciben envíos por este canal:
  -- {"companies": ["texto contenido en el nombre de la empresa"],
  --  "keywords": ["texto contenido en cargo, especialidad o empresa"]}
  recipient_exclusions jsonb not null default '{"companies": [], "keywords": []}'::jsonb,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint tenant_outbound_channels_provider_check check (provider in ('kapso'))
);

create unique index if not exists idx_outbound_channels_phone
  on public.tenant_outbound_channels(phone_number_id)
  where phone_number_id is not null;

alter table public.tenant_outbound_channels enable row level security;

drop trigger if exists tenant_outbound_channels_updated_at on public.tenant_outbound_channels;
create trigger tenant_outbound_channels_updated_at before update on public.tenant_outbound_channels
  for each row execute function update_updated_at();

-- ─── SEGUIMIENTOS DE PROPUESTA ────────────────────────────
-- Una fila por tarea "Enviar WhatsApp de seguimiento…" que crea check-deals.
-- status:
--   scheduled  pendiente de envío
--   sending    reclamado por una corrida; si el proceso muere aquí NO se
--              reenvía solo (preferimos como máximo un envío)
--   sent       Kapso aceptó el envío
--   skipped    no se envió (sin celular, baja, tarea ya cerrada…) → skip_reason
--   failed     Kapso lo rechazó, o Meta reportó el fallo después (webhook)
--   cancelled  el comercial pidió no enviarlo
create table if not exists public.wa_followups (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references public.tenants(id) on delete cascade,

  hubspot_task_id text not null,
  contact_id text,
  deal_id text,
  phone text,
  first_name text,
  company text,
  due_at timestamptz not null,

  status text not null default 'scheduled',
  skip_reason text,
  wamid text,
  error text,
  -- El envío salió pero HubSpot no se pudo actualizar (completar/reabrir/nota).
  hubspot_error text,
  attempts integer not null default 0,
  source text not null default 'cron',

  sent_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint wa_followups_status_check
    check (status in ('scheduled', 'sending', 'sent', 'skipped', 'failed', 'cancelled')),
  constraint wa_followups_source_check check (source in ('cron', 'backfill')),
  constraint wa_followups_task_unique unique (tenant_id, hubspot_task_id)
);

create index if not exists idx_wa_followups_due
  on public.wa_followups(tenant_id, due_at)
  where status = 'scheduled';
create index if not exists idx_wa_followups_wamid
  on public.wa_followups(wamid)
  where wamid is not null;

alter table public.wa_followups enable row level security;

drop trigger if exists wa_followups_updated_at on public.wa_followups;
create trigger wa_followups_updated_at before update on public.wa_followups
  for each row execute function update_updated_at();

-- ─── ENVÍOS (estado por wamid) ────────────────────────────
-- Cada mensaje que sale por el canal (seguimiento o visita virtual). El
-- webhook actualiza el estado por wamid: accepted → delivered → read, o failed.
create table if not exists public.wa_outbound_messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references public.tenants(id) on delete cascade,

  kind text not null,
  followup_id uuid references public.wa_followups(id) on delete set null,
  contact_id text,
  deal_id text,
  recipient_name text,
  phone text not null,
  template_name text,
  piece_slug text,
  piece_title text,
  -- sandbox | live
  mode text not null,
  wamid text not null,
  status text not null default 'accepted',
  error jsonb,
  -- Número (del agente) que pidió el envío; recibe el aviso si falla.
  requested_by text,
  failure_notified_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint wa_outbound_kind_check check (kind in ('followup', 'virtual_visit')),
  constraint wa_outbound_status_check check (status in ('accepted', 'delivered', 'read', 'failed')),
  constraint wa_outbound_wamid_unique unique (wamid)
);

create index if not exists idx_wa_outbound_tenant
  on public.wa_outbound_messages(tenant_id, created_at desc);

alter table public.wa_outbound_messages enable row level security;

drop trigger if exists wa_outbound_messages_updated_at on public.wa_outbound_messages;
create trigger wa_outbound_messages_updated_at before update on public.wa_outbound_messages
  for each row execute function update_updated_at();

-- ─── BAJAS ────────────────────────────────────────────────
-- Teléfonos que no reciben más envíos del canal. phone en dígitos, sin "+".
-- source: button (botón "no recibir más") | marketing_preference (evento de
-- Kapso/Meta) | api_error (Kapso rechazó por preferencia de marketing) | manual.
create table if not exists public.wa_opt_outs (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references public.tenants(id) on delete cascade,
  phone text not null,
  source text not null,
  -- false = el contacto volvió a aceptar marketing (evento "resumed"). Se
  -- conserva la fila con su sequence para descartar eventos viejos que lleguen
  -- tarde (Kapso los entrega sin orden). Una baja por botón no se reactiva así.
  active boolean not null default true,
  -- marketing_preference.sequence del último evento aplicado (llegan sin orden).
  sequence bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint wa_opt_outs_source_check
    check (source in ('button', 'marketing_preference', 'api_error', 'manual')),
  constraint wa_opt_outs_unique unique (tenant_id, phone)
);

alter table public.wa_opt_outs enable row level security;

drop trigger if exists wa_opt_outs_updated_at on public.wa_opt_outs;
create trigger wa_opt_outs_updated_at before update on public.wa_opt_outs
  for each row execute function update_updated_at();

-- ─── PIEZAS DE CONTENIDO (visita virtual) ─────────────────
create table if not exists public.wa_content_pieces (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references public.tenants(id) on delete cascade,

  slug text not null,
  title text not null,
  product text,
  especialidades text[] not null default '{}',
  -- URL pública (Supabase Storage) de la imagen del encabezado de la plantilla.
  image_url text not null,
  template_name text not null,
  template_lang text not null default 'es',
  -- Variables del cuerpo, en orden: tokens first_name | company | piece_title |
  -- sender_label, o {"name": "...", "value": "<token>"}.
  template_params jsonb not null default '["first_name"]'::jsonb,
  -- Texto del cuerpo de la plantilla con {{first_name}}, {{company}}… para
  -- mostrar la vista previa al comercial (Meta no lo devuelve al enviar).
  body_preview text,
  active boolean not null default true,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint wa_content_pieces_slug_unique unique (tenant_id, slug)
);

alter table public.wa_content_pieces enable row level security;

drop trigger if exists wa_content_pieces_updated_at on public.wa_content_pieces;
create trigger wa_content_pieces_updated_at before update on public.wa_content_pieces
  for each row execute function update_updated_at();
