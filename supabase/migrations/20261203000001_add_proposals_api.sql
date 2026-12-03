-- Generación de propuestas económicas desde WhatsApp. Si proposals_api_url
-- está definida, el agente ofrece la herramienta generate_proposal: llama a la
-- API del generador de propuestas del cliente (p.ej. qna-propuestas,
-- POST {url}) con `Authorization: Bearer {proposals_api_secret}`, recibe el
-- PDF, se lo envía al comercial por WhatsApp y lo adjunta en el CRM.
-- El secreto se enmascara en el panel de administración como los demás tokens.
alter table public.tenants
  add column if not exists proposals_api_url text,
  add column if not exists proposals_api_secret text;
