# Z-Agent

Multi-tenant WhatsApp AI Agent con soporte para múltiples CRMs.

## Arquitectura

- **Next.js 15** (App Router, Server Components)
- **Supabase** (PostgreSQL + Auth)
- **Claude Sonnet 5.5** vía API de Anthropic (agente con tool use — configurable vía `AGENT_MODEL`)
- **Kapso** (opcional, por tenant) como canal de WhatsApp
- **Meta WhatsApp Business API** (mensajería)
- **Upstash Redis** (rate limiting)
- **Vercel** (hosting)

## Tipos de cliente soportados

| Tipo | crm_type | Datos viven en |
|---|---|---|
| Cliente con HubSpot | `hubspot` | HubSpot del cliente |
| Cliente sin CRM externo | `native` | Supabase (CRM nativo) |
| Cliente con Salesforce | `salesforce` | (a futuro) |

## Estructura

```
z-agent/
├── app/
│   ├── api/
│   │   ├── webhook/route.ts          ← Webhook de WhatsApp
│   │   └── admin/tenants/             ← API REST del panel
│   ├── admin/
│   │   ├── page.tsx                  ← Dashboard principal
│   │   └── login/page.tsx            ← Login
│   ├── layout.tsx
│   └── globals.css
├── lib/
│   ├── agent.ts                      ← Agente Claude
│   ├── tenants.ts                    ← Gestión de tenants
│   ├── whatsapp.ts                   ← Envío WA
│   ├── supabase.ts                   ← Cliente Supabase
│   └── crm/
│       ├── types.ts                  ← Interface CrmAdapter
│       ├── hubspot.ts                ← Adapter HubSpot
│       ├── native.ts                 ← Adapter Supabase nativo
│       └── index.ts                  ← Factory
├── supabase/
│   ├── schema.sql                    ← Snapshot consolidado (referencia)
│   └── migrations/                   ← Migraciones versionadas (fuente de verdad)
├── prompts/                          ← Solo plantillas anonimizadas (*.example.md)
├── .env.example                      ← Plantilla de variables de entorno
└── package.json
```

## Setup

### 1. Instalar dependencias

```bash
npm install
```

### 2. Crear proyecto en Supabase

1. Ve a [supabase.com](https://supabase.com) → New Project
2. Cuando esté listo, ve a **SQL Editor**
3. Pega el contenido de `supabase/migrations/20260504000001_initial_schema.sql` y ejecuta
   (o usa Supabase CLI: `supabase db push`)
4. Ve a **Settings → API** y copia:
   - Project URL
   - anon (public) key
   - service_role (secret) key

### 3. Crear DB de Upstash Redis (rate limiting)

1. Ve a [console.upstash.com/redis](https://console.upstash.com/redis) → Create Database
2. Region: la más cercana a tu deploy de Vercel
3. Copia **REST URL** y **REST Token**

### 4. Configurar variables de entorno

```bash
cp .env.example .env.local
```

Edita `.env.local` con tus valores. Ningún archivo `.env*` se versiona, salvo la plantilla `.env.example`. Genera secrets con:

```bash
openssl rand -hex 32   # ADMIN_SECRET, WEBHOOK_VERIFY_TOKEN, CRON_SECRET
```

Los tokens de WhatsApp y HubSpot de cada cliente no van en `.env.local`: se guardan en la tabla `tenants` y se editan desde `/admin`.

### 5. Correr en local

```bash
npm run dev
```

Abre [http://localhost:3000](http://localhost:3000) — te redirige a `/admin`.

### 6. Deploy a Vercel

```bash
git init
git add .
git commit -m "feat: z-agent initial setup"
git remote add origin https://github.com/TU_USUARIO/z-agent.git
git push -u origin main
```

En Vercel: Import repo → agregar las variables de entorno → Deploy.

### 7. Webhook en Meta Developers

URL: `https://tu-proyecto.vercel.app/api/webhook`
Token de verificación: el valor de `WEBHOOK_VERIFY_TOKEN`.

### 8. (Opcional) Notificación de propuesta vía WhatsApp

Cuando un deal entra a la etapa "Propuesta enviada" en HubSpot, el sistema envía un WhatsApp automático al cliente. Para habilitarlo:

**8.1 Crear plantilla en Meta Business Manager**
1. Ve a **WhatsApp Manager → Templates → Create Template**
2. Categoría: `UTILITY`, Idioma: `Español`
3. Nombre: `proposal_sent` (o el que prefieras)
4. Cuerpo:
   ```
   Hola {{1}}, te enviamos la propuesta económica de [Tu Empresa].
   Cualquier pregunta, responde a este mensaje.
   ```
5. Submit → espera 24-48h por aprobación

**8.2 Configurar el tenant**
1. En `/admin`, edita el cliente (ya tiene que existir con su token de HubSpot)
2. Click en **"Cargar pipelines de HubSpot"** — verás todos los stages con sus IDs
3. Click en el botón **"propuesta"** del stage que corresponda al "propuesta enviada" del cliente
4. (Recomendado) Mapea también las otras 4 etapas (`saludo`, `presentación`, `cierre`, `perdido`) con el dropdown `→map` para que el agente pueda mover deals correctamente
5. Pega el nombre del template aprobado (`proposal_sent`)
6. Guarda

**8.3 Vercel Cron**
El cron está en `vercel.json` corriendo cada 5 min. Necesitas la env var `CRON_SECRET` (genera con `openssl rand -hex 32`). Vercel la envía automáticamente al endpoint.

### 9. (Opcional) Canal de salida: WhatsApp del comercial

Un tenant puede tener un segundo número, solo de salida: el WhatsApp del propio comercial, conectado a Kapso por coexistencia. Desde él salen los **seguimientos automáticos de propuesta** (cron diario `/api/cron/send-followups`, 10 a. m. Bogotá, nunca en domingo) y las **visitas virtuales** que el comercial le pide al agente (pieza con imagen, máximo 10 contactos, siempre con vista previa y confirmación). Lo que entra a ese número nunca llega al agente. Detalle en `CLAUDE.md` → "Two numbers".

1. Corre la migración `supabase/migrations/20261206000001_add_outbound_channel.sql`.
2. En `/admin`, edita el cliente → "Canal de salida": `phone_number_id`, número visible, nombre del comercial, API key del proyecto de Kapso, secreto del webhook, plantilla de seguimiento y sus variables, exclusiones. Guarda con "Guardar canal".
3. En Kapso, crea un webhook del número (formato `kapso`) hacia `https://tu-proyecto.vercel.app/api/webhook/kapso-outbound` con los eventos `whatsapp.message.delivered`, `whatsapp.message.read`, `whatsapp.message.failed`, `whatsapp.message.received` y `whatsapp.contact.marketing_preference_changed`, y el mismo `secret_key` del paso 2.
4. Carga las piezas de la visita virtual en `wa_content_pieces` (imagen pública en Supabase Storage).
5. Variables en Vercel: `WA_OUTBOUND_MODE` (empieza en `off` o `dry_run`), `WA_OUTBOUND_ALLOWLIST` y, para el sandbox de Kapso, `WA_OUTBOUND_SANDBOX_PHONE_ID`, `WA_OUTBOUND_SANDBOX_API_KEY`, `WA_OUTBOUND_SANDBOX_WEBHOOK_SECRET`.
6. Verifica que la clave de HubSpot puede actualizar tareas (sobre una tarea de prueba):
   ```bash
   node --env-file=.env.local --import tsx scripts/verify-hubspot-task-update.ts <tenant-id> <task-id>
   ```
7. (Opcional) Registra las tareas de seguimiento ya abiertas:
   ```bash
   node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id>          # simulación
   node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id> --apply  # inserta
   ```
8. Activa "Enviar los seguimientos…" y/o "Permitir visitas virtuales…" en el panel.

## Uso

### Agregar un cliente

1. Abre `/admin` y haz login
2. Clic en "Nuevo cliente"
3. Selecciona el tipo de CRM:
   - **CRM nativo** — Z-Agent guarda los datos en Supabase
   - **HubSpot** — Z-Agent lee/escribe en el HubSpot del cliente
4. Completa credenciales de WhatsApp y CRM
5. Guarda

### Hablar con el agente

Desde tu WhatsApp personal escríbele al número configurado:

```
Busca el contacto de Hospital San José
Registra que hablé con María Torres, mostró interés
Mueve el deal de Clínica Norte a propuesta
Crea una tarea para llamar a Fundación Valle el lunes
```

El agente decide internamente si la acción va a HubSpot o al CRM nativo
según el `crm_type` del tenant.

## Agregar un nuevo CRM (ej: Salesforce)

1. Crea `lib/crm/salesforce.ts` que implemente `CrmAdapter`
2. En `lib/crm/index.ts`, agrega el case `salesforce`
3. En el panel admin, agrega la opción en el selector
4. Listo — el agente lo usa automáticamente

## Comandos

```bash
npm run dev      # Desarrollo local
npm run build    # Build de producción
npm run start    # Correr build local
npm run lint     # Linter
npm test         # Tests unitarios
```

Despliegue de Claude + Kapso: 13-nov-2026
