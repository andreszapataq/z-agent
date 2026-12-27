# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # Start dev server (http://localhost:3000 → redirects to /admin)
npm run build    # Production build
npm run start    # Run production build locally
npm run lint     # ESLint
npm test         # Unit tests (node:test + tsx): contact rules, inbound parsing, WhatsApp channel, outbound channel flows

# Operator scripts (read .env.local; never print tokens)
node --env-file=.env.local --import tsx scripts/verify-hubspot-task-update.ts <tenant-id> <task-id>   # can the HubSpot key PATCH a task? (restores it)
node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id> [--apply]          # register open follow-up tasks in wa_followups
```

## Architecture

Z-Agent is a **multi-tenant WhatsApp AI agent** that connects the WhatsApp Business API (Meta directly or through Kapso) to CRMs. Each tenant (client company) has its own WhatsApp channel and credentials, CRM type, and system prompt. The model is Claude (Anthropic API).

### Message flow

```
WhatsApp user → Meta API (directo, o Kapso reenviando el payload de Meta) → POST /api/webhook
  → firstTimeSeen()           (dedupe por message.id; Meta y Kapso reintentan)
  → getTenantByPhone()        (match phone_number_id to tenant)
  → toAgentInput()            (lib/inbound.ts: texto, contacto compartido, foto, PDF; nota de voz → pide dictado)
  → processMessage()          (Claude agent loop in lib/agent.ts)
  → CrmAdapter methods        (HubSpot or native Supabase)
  → sendWhatsAppMessage()     (reply via Meta Graph API or Kapso proxy, per tenant.whatsapp_provider)
```

This is the **agent number**. A tenant may also have a second, **outbound-only** number (the commercial's own WhatsApp) — see [Two numbers](#two-numbers-agent-and-outbound-channel-liboutbound). Events from that number never reach `processMessage`: `/api/webhook` drops any `phone_number_id` that belongs to an outbound channel.

A message that is exactly `#ventana` (from an authorized sender) only opens the 24 h window: it is logged and never reaches `processMessage` (see the daily digest). The webhook responds 200 immediately and processes async (`processIncomingMessage` is fire-and-forget). Only messages from `tenant.owner_number` or one of `tenant.authorized_numbers` are processed (`isAuthorizedSender` in `lib/authorized.ts`). The owner is the main number; authorized numbers (an admin testing, a sales assistant) talk to the agent the same way, each with its own conversation memory (memory is keyed by phone). The daily digest and the outbound notices go to `tenant.notification_numbers` (`notificationRecipients`), or only to the owner when that list is empty; listed numbers that can't talk to the agent are ignored.

### Agent loop (`lib/agent.ts`)

Runs up to 10 Claude iterations using `anthropic.messages.create` with `tools`. Each iteration either ends with a final text response (`stop_reason !== "tool_use"`) or executes one or more `tool_use` blocks, whose results go back as `tool_result` blocks in a user turn. The model defaults to `claude-sonnet-5-6` (override via `AGENT_MODEL`) with `effort: "medium"` set explicitly, because the default effort differs between models. The system prompt is sent as two blocks: a stable one (tenant prompt + code rules) marked with `cache_control` so it is billed at cache-read price, and a dynamic one (date, recent tasks). The request also sets top-level `cache_control` (automatic caching of the conversation tail), so from the 2nd loop iteration on the history and earlier `tool_result`s are read from cache instead of billed as fresh input; it does not change what the model sees. Keep both markers on the same TTL (5 min): measured traffic showed cold writes only after gaps >1h, where a 1h TTL would cost more, not less. Images (business cards, surgery orders) are passed as base64 image blocks and PDFs (≤ 10 MB) as `document` blocks; neither is stored, so the next turn only sees the text of the reply. Token usage per turn is logged as `activity_log.action = "model_usage"`. Recent conversation turns are reinjected (see [Conversation memory](#conversation-memory-libconversationts)). All iterations are logged to the `activity_log` table.

### Where the agent's instructions live (and when to touch each)

The system prompt the model sees is assembled in `processMessage` from **three layers**. Knowing which layer to edit is the difference between a one-line fix and chasing the same bug twice.

| Layer | What it is | Lives in | Needs deploy? | Scope |
|---|---|---|---|---|
| **1. Logic / tools** | `TOOLS` array, the tool-dispatch `switch`, the CRM adapters. The ground truth of what the agent *can* do and how it actually behaves. | Code (repo) | Yes | All tenants |
| **2. Code prompt blocks** | `dateContext`, `stagesContext`, `notesContext`, `tasksContext`, `listTasksContext`, `completeTaskContext`, `recentTasksContext` — concatenated onto the system prompt. Shared guidance on *how to use* the tools. | Code (`lib/agent.ts`) | Yes | All tenants |
| **3. `tenant.system_prompt`** | Persona, business context, tone, per-client policy. Prepended as the first block. | **Supabase `tenants` table** | **No** — effect is immediate | One tenant |

Mental model: **code = what the agent CAN do; prompt = what it SHOULD do.** A behavior bug can live in either, or in a *mismatch* between them.

Decision heuristic when adjusting behavior:

1. **Is the desired behavior even possible with current code/tools/data?** If not → code change (layer 1), usually plus a layer-2 block telling the model how to use the new capability. (Example: conversation memory — no prompt wording can create memory the code doesn't pass in.)
2. **Possible, but the agent does the wrong thing** → it's a prompt issue. Cross-tenant? → layer 2. Specific to one client (business/tone/policy)? → layer 3. (Example: "pendiente ≠ hoy" was a pure layer-2 fix; adding the `negociación` stage description was a layer-3 fix.)
3. **After ANY code change, scan all prompt layers for statements that now contradict what the code does — and especially after adding/changing a tool, check whether each `tenant.system_prompt` routes to it.** This step is easy to skip and bites hard. Two precedents: (a) when conversation memory was added (code), `tenant.system_prompt` still said *"cada mensaje llega sin memoria… pide que repita el contacto"* — the stale prompt actively sabotaged the new capability until it was rewritten; (b) when `searchCompany` was added (code), the QNA prompt's "CONSULTAS DE INFORMACIÓN" section still only mentioned `search_contact`/`search_deal`, so company-existence questions were routed to the wrong tool until the prompt was updated.

⚠️ **Process caveat & versioning**: layer 3 lives in the DB (fast, no deploy, per-client). **The live version is the `system_prompt` column of the tenant's row in the Supabase `tenants` table** (e.g. row `qna-medical`); that is what the agent uses. Because the repo is **public**, real client prompts are **not versioned**: each tenant keeps a local working copy at `prompts/<tenant-id>.md` (e.g. `prompts/qna-medical.md`), which is gitignored (`prompts/*.md`) and lives only on the operator's disk. The repo holds only **anonymized templates** (`prompts/*.example.md`, e.g. [`prompts/qna-medical.example.md`](prompts/qna-medical.example.md)) with the same structure and generic rules, no people, brands or client-specific business rules, and fictitious phone numbers. **When you change a tenant prompt**, edit the local copy, apply the same text to the DB row (`UPDATE tenants SET system_prompt = … WHERE id = …`, effect immediate) and bump the "Última sincronización" line in the local copy. Update the `.example.md` template only when the structure or the generic rules change, never with client data. Since the local copy is not in git, the DB is the only shared copy: back it up before large edits (e.g. `select system_prompt from tenants where id = …`).

### Conversation memory (`lib/conversation.ts`)

Each incoming WhatsApp message used to start a fresh model context, which broke any multi-turn flow: when the agent asked "¿Confirmas que marque la tarea?" and the user replied "Sí", the next message had no idea which task — and the model would hallucinate a `task_id` (e.g. `"1"`), causing a 404 on `complete_task`.

Now `processMessage(userMessage, tenant, phone)` loads and reinjects recent turns:

- **Storage**: `conversation_messages` table (`tenant_id`, `phone`, `role`, `content`, `metadata jsonb`), keyed by tenant + the interlocutor's phone (the owner's number). Only the **textual** user/assistant turns are stored — not the intermediate `tool_calls`/`tool` messages.
- **Window**: last 12 messages within the last 6h (`HISTORY_WINDOW_MINUTES` / `HISTORY_MAX_MESSAGES` in `lib/conversation.ts`). Reinjected between the system prompt and the current user message.
- **Real task IDs**: textual turns alone don't carry the `task_id`, so a confirmation turn ("Sí") had no real ID to act on. When the agent runs `list_tasks`, the loop captures the returned tasks (id/title/dueDate/status/deal/contact, capped at 15) and persists them in `metadata.tasks` on that turn's assistant message. On the next turn, `loadConversationHistory` returns these as `recentTasks`, which are injected into the system prompt ("📌 TAREAS QUE YA LE MOSTRASTE..."). The prompt forbids inventing IDs and requires using a real `id` from `list_tasks` or that section. This makes completion-by-confirmation deterministic.
- **Persistence points**: the user turn is saved on entry; the final assistant reply is saved via the `finish()` helper before every return (with `metadata.tasks` when tasks were listed). All saves fail-open — a Supabase error logs and continues, never breaking the agent.
- **Tool trace**: textual history alone made the model see past replies like "No encontré a nadie" / "Listo, registré" with no tool calls behind them; the anti-hallucination rule then led it to apologize for "not having verified". Each assistant turn now stores `metadata.actions` (one-line summaries of the tools it ran, with real IDs — `lib/tool-trace.ts`), and `loadConversationHistory` appends them to that turn as an internal `[Registro interno …]` note. The `historyContext` block tells the model to trust it, reuse the IDs and never mention it.
- **WhatsApp formatting**: every reply goes through `formatForWhatsApp` (`lib/whatsapp-format.ts`) before saving/sending — Markdown `**bold**`, `# headings` and `[links](url)` become WhatsApp `*bold*` and plain text.
- **Not stored here**: the daily digest is sent by the cron (`lib/daily-digest.ts`), not through `processMessage`, so it is **not** in conversation memory. Replies to the digest work anyway because the agent re-runs `list_tasks`.

### CRM adapter pattern (`lib/crm/`)

`CrmAdapter` interface in `types.ts` defines the action methods: `searchContact`, `searchCompany`, `createContact`, `updateContact`, `createCompany`, `searchDeal`, `createDeal`, `moveDeal`, `createNote`, `createTask`, `listTasks`, `completeTask`, `pipelineSummary` (plus `listStages` for pipeline labels). Two implementations exist:

- **`HubSpotAdapter`** — calls HubSpot CRM v3 API with the tenant's `hubspot_token`. Stage names are resolved via per-tenant `tenant.stage_map` (Spanish → real HubSpot stageIds for that tenant's pipeline). Falls back to `DEFAULT_HUBSPOT_STAGE_MAP` (default HubSpot pipeline) if the tenant hasn't configured a map.
- **`NativeAdapter`** — reads/writes directly to Supabase tables (`contacts`, `deals`, `notes`, `tasks`) scoped by `tenant_id`. Note: the native schema has no Company object — `searchCompany` checks distinct `contacts.company` text values, the best available signal.

`searchCompany` takes a **list** of names and returns a per-name `status` — `exists` | `possible` | `not_found` | `error` — never a naive boolean (one tool call covers N companies, so a "which of these exist?" question doesn't exhaust the 10-iteration loop). HubSpot hits the real Company object (`/crm/v3/objects/companies/search`); needs the `crm.objects.companies.read` scope on the tenant token or it 403s (returns `error`, never a wrong match). Name matching lives in `lib/crm/match.ts`.

Why the `status` enum and not a boolean: real CRM names rarely match the dictated text. Two empirically-confirmed quirks drove the design — **(1)** HubSpot's `query` does prefix-match per token and requires *all* tokens to be present, so searching "Centros Hospitalarios del Caribe **S.A.S.**" returns 0 when it's stored without the suffix. Fix: `stripLegalSuffix` runs on the query (companies are often created without the org-type unless the client insists on it). **(2)** Some names genuinely differ ("Clínica Porto Azul" is stored as "Clínica Portoazul Auna"). `searchOne` does a second, looser pass (first 2 tokens — prefix-match reaches "Portoazul") and returns any non-exact candidate as `status: "possible"`. The prompt (`companiesContext`) then makes the agent **show the candidate and ask the user to confirm** rather than silently merge or deny — a wrong "it exists" (skips a needed create) and a wrong merge are both worse than asking. This beats even Claude.ai's HubSpot MCP, which classified the Portoazul case as non-existent.

⚠️ **Rate limit**: HubSpot's *search* endpoints have a special low cap (~4-5 req/s per account). A naive `Promise.all` over N names made most requests bounce with 429 (reported back as "no se pudo verificar por límite de consultas" — the anti-hallucination guardrail correctly refused to guess). So `HubSpotAdapter.searchCompany` runs a **concurrency pool (3 at a time) with retry+backoff on 429** (`searchWithRetry`), not full parallelism. Any new feature that fans out HubSpot search calls must do the same — `pipelineSummary` does (one `limit: 1` search per stage of the tenant's pipeline, reading the search's `total`).

`pipelineSummary` (tool `pipeline_summary`, prompt block `pipelineContext`) answers "how many deals per stage / in total" in one call; counts deals, not clients, and has no owner filter yet (with a single commercial it isn't needed). New deals get an owner: `createDeal` sets the tenant's `hubspot_owner_id`, and the proposal-email cron sets the email's sender (falling back to the tenant owner), same as contacts and tasks. Anything it can't count (emails sent, contacts, companies, amounts) the agent says so instead of guessing; ad-hoc analysis belongs in Claude.ai with the HubSpot connector, not in a new tool.

`attachFile` is an **optional** adapter method (HubSpot implements it; native has no file storage) — check for it before calling.

`lib/crm/index.ts` is the factory — `getCrmAdapter(tenant)` returns the right implementation. To add Salesforce or any new CRM: implement `CrmAdapter`, add the case in `index.ts`.

### Multi-tenancy

Tenants live in the `tenants` Supabase table (text primary key, e.g. `"qna-medical"`). Each tenant row holds its own WhatsApp credentials, CRM type, HubSpot token (if applicable), and system prompt. `lib/tenants.ts` exposes CRUD helpers. The admin panel at `/admin` manages tenants via the REST API at `/api/admin/tenants`. Bodies are validated with Zod (`lib/schemas.ts`).

### Auth (admin panel)

Single shared secret stored in `ADMIN_SECRET`. The login page POSTs to `/api/admin/auth`; on success the server sets an **HttpOnly, SameSite=Lax, Secure (in prod) cookie** named `z-admin-session` containing a SHA-256 hash of the secret (12h TTL). All admin endpoints check the cookie via `isAuthenticated()` in `lib/admin-auth.ts` (uses `crypto.timingSafeEqual`). Logout posts to `/api/admin/logout` which clears the cookie. No JWT, no DB sessions.

### Proposal follow-up (HubSpot task only)

When a HubSpot deal enters the configured proposal stage (or when `pollProposalEmails` syncs an email sent with the proposal template), the cron creates a follow-up **HubSpot task** for the commercial. **No WhatsApp message is sent to the commercial per deal** — that role is covered by the consolidated [daily digest](#daily-task-digest-proactive-whatsapp). Sending one push per proposal proved noisy (50+ per day) and unreliable (24h WhatsApp service window often closed over weekends; Meta's Cloud API accepts the request with 2xx then silently fails delivery via a status webhook). The WhatsApp **to the client** can be automated per tenant through the outbound channel (flow 1 below), which completes this same task.

- **Trigger**: `/api/cron/check-deals` runs at 12:00 UTC daily (= 7am Bogotá). It runs **before** the daily digest (8am Bogotá) so the newly-created tasks are visible in the same morning's digest. Two stages inside: `pollProposalEmails` → `pollProposalNotifications` (in `lib/hubspot-poll.ts`).
- **Task shape**: title `Enviar WhatsApp de seguimiento a {firstname} de {company} ({phone}) — {deal label}`, where `{phone}` is the contact's **mobile** (`mobilephone`, or `phone` when it holds a +573… mobile — old contacts) or `(sin teléfono)`; a landline is never used, since the follow-up is a WhatsApp. Due **today 09:00 Bogotá** — i.e. ~2 hours after the cron run. Since the cron only picks up emails sent _before_ today's 7am scan, "today" from the cron's perspective is "next day" from the email's perspective (≥16h of review time for the client in the typical 9am–6pm proposal-send window). Exception: **a run on a Sunday or a Colombian public holiday dates the task the next sending day** (no follow-ups on Sundays or holidays — e.g. Sunday → Monday, 25-Dec → 26-Dec; Saturdays are sending days; `followupDueDate` in `lib/outbound/schedule.ts`, holidays computed in `lib/outbound/holidays-co.ts`: fixed dates, Ley Emiliani Mondays and Easter-based). If the tenant has an outbound channel, the task's id is also stored in `wa_followups` for the automatic send (see [Two numbers](#two-numbers-agent-and-outbound-channel-liboutbound)); `HubSpotAdapter.createTaskDetailed` returns that id.
- **Reminder**: `hs_task_reminders` is a **multi-value `enumeration` property** ("The dates when reminders will be sent") set in `HubSpotAdapter.createTask`. It is serialized as a **string of epoch-ms values joined by `;`** (e.g. `"1780322400000;1780405200000"`). A single value (`"1780408800000"`) is the common case and casts fine. The **JSON-array form (`[dueTs]`) is rejected** by HubSpot with `INVALID_DATE` ("Expected to be an epoch timestamp") and 400s the whole task creation — this once broke both chat-created tasks and proposal follow-ups; never reintroduce it. Reminders fire only if the task has an owner. **No reminder when the agent sends the WhatsApp itself** (`skipReminder`, decided by `isAutomaticFollowup` in `lib/outbound/followups.ts`: follow-ups enabled, mode `live`/`sandbox`, mobile present, not opted out, allowed recipient; any doubt keeps the reminder): the digest already announces it and a failure triggers a notice. Two reminder shapes otherwise:
  - **Normal task / proposal follow-up**: one reminder **at** the due time (`[dueTs]`).
  - **Appointment** (`createTask({ isAppointment: true })`): two reminders **before** the due time — **(1) the evening before at 19:00 Bogotá** and **(2) 1 hour before**. The eve-before reminder is anchored to a fixed clock time on the *previous calendar day* (not a flat `dueTs − 24h`): a 24h-flat offset for a "mañana 11am" appointment lands at *today 11am*, which is usually already past and gets dropped, leaving only one reminder — anchoring to the previous evening guarantees an appointment booked the day before still gets a night-before alert. Computed via epoch math from the appointment day's midnight (`new Date(`${dueDate}T00:00:00-05:00`) − 24h + 19h`); safe because Bogotá is UTC-5 with no DST. Past timestamps are dropped (and if both fall in the past it falls back to `[dueTs]` so the appointment is never left with no alert). Driven by the `is_appointment` param on the `create_task` tool + the `appointmentContext` prompt block (layer 2), which routes "cita/reunión/visita with a specific time" to it and requires a `due_time`. An appointment is still a **Task** (it keeps `hs_task_reminders` + the task queue — the Meetings object has no API reminder field) but is typed `hs_task_type: "MEETING"` instead of `"TODO"` so it reads/filters as a Reunión in HubSpot. The native adapter accepts but ignores `isAppointment` (no native reminder system).
- **Owner**: prefers the deal's `hubspot_owner_id`, falls back to `tenant.hubspot_owner_id`. If neither is set we log a warning — without owner, HubSpot won't fire the reminder.
- **Dedup**: `activity_log.action = 'proposal_followup_queued'` keyed on `details->>deal_id`.
- **Resend re-arm**: the dedup above is permanent per `deal_id`, which suppressed the follow-up when a bounced proposal was corrected and re-sent (the bounced send already created deal + task, so the real send got no reminder). The email poll is blind to delivery status — a bounce looks identical to a delivery. Fix: when `syncTenantEmails` syncs a **new** proposal email (new `email_id`, so not a reprocess) onto a **pre-existing** deal (`dealAction` `moved` or `already_at_stage`, i.e. a genuine re-send — `created` is skipped since it has no prior follow-up), it renames that deal's prior `proposal_followup_queued` row to **`proposal_followup_resent`**. Because the email sync runs *before* `pollProposalNotifications` in the same cron (`check-deals`) and the notification dedup only matches `action = 'proposal_followup_queued'`, the rename re-arms exactly one fresh follow-up for the new send without breaking the daily anti-spam dedup. Rename (not delete) preserves the audit trail. Idempotent: the `email_id` dedup ensures each re-send re-arms only once.
- **Auth**: `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends this when `CRON_SECRET` is set).

### Economic proposals (PDF) from WhatsApp (`lib/proposals.ts`)

The commercial asks the agent for a proposal; the agent returns the PDF in the chat and attaches it in HubSpot. **The agent never emails the client**: HubSpot's API can't send 1:1 sales emails on QNA's plan (Sales Hub Starter — sequences need Pro, single-send needs Marketing Enterprise), so the commercial sends it from HubSpot with the proposal template, attaching the PDF. That send is what the existing cron detects (`pollProposalEmails`) to move the deal to "propuesta" and create the follow-up task — so the agent must **not** move the deal when generating (generate ≠ send; rule 6 of `proposalContext`), nor offer to create one when the contact has none: the cron creates it at the proposal stage when the email goes out.

- **PDF source**: the tenant's own generator, not Z-Agent. For QNA it's `qna-propuestas` (`POST /api/proposals`, separate repo/Vercel project), which owns the letter template and both price lists (IPS / distribuidor). Z-Agent only collects the data and calls it with `Authorization: Bearer <tenant.proposals_api_secret>`; `fetchProposalPdf` rebuilds errors as plain `Error`s (no axios config → no secret in logs) and decodes the API's JSON error details so the agent can ask for the right field.
- **Enablement**: `generate_proposal` is offered to the model (and `proposalContext`, layer 2, is appended to the prompt) only when the tenant has both `proposals_api_url` and `proposals_api_secret` (`toolsForTenant`). `proposals_api_secret` is in `TOKEN_FIELDS`, so the admin panel only ever sees it masked; the panel has no inputs for these two columns yet — set them in the DB.
- **Inputs**: client type (`ips` | `distribuidor`), institution, contact (with title), role, "Ciudad - Departamento", discount 0–50 and payment terms (30/60/90/contado), validated by `validateProposalParams` before the API call. The agent fills what the CRM already has without asking: `searchContact` returns the company's HubSpot «Tipo» as `companyType` (Spanish label; `Revendedor` → distribuidor price list) and its City + State/Region as `companyLocation` ("Cali - Valle del Cauca", `formatLocation` in `lib/crm/contact-rules.ts`). Discount and terms are never invented in code: the agent uses what the user said, else the defaults the **tenant prompt** defines (layer 3, a "PROPUESTAS ECONÓMICAS" section), else asks. Either way it shows a summary (defaults marked "por defecto") and waits for an explicit "sí".
- **Delivery**: `uploadWhatsAppMedia` + `sendWhatsAppDocument` (`lib/whatsapp.ts`, same `/{phone_id}/media` endpoint for Meta and Kapso) send the PDF to the requester mid-loop; then `crm.attachFile` (optional `CrmAdapter` method; HubSpot only) uploads it to HubSpot Files as **PRIVATE** under `/Z-Agent/Propuestas` and creates a note with `hs_attachment_ids` on the contact and/or deal. Failing to attach doesn't fail the tool (the PDF is already in the chat); the reason goes back in `crm` (403 = the HubSpot key lacks the **`files.write`** scope; HubSpot's scopes are granular now — there is no single `files` scope, and the files/folders *search* endpoints also require `files.ui_hidden.read`, which Z-Agent doesn't need, so don't use them to check access). Logged as `activity_log.action = 'proposal_generated'`.

### Daily task digest (proactive WhatsApp)

When `tenant.daily_digest_enabled = true`, the system sends a daily WhatsApp **free-form** message to each notification recipient (`tenant.notification_numbers`, or `tenant.owner_number` if empty) summarizing pending tasks.

- **Trigger**: Vercel Cron hits `/api/cron/daily-tasks` once per day at 13:00 UTC (= 8am Bogotá).
- **Polling logic**: `lib/daily-digest.ts` calls `crm.listTasks({ fromDate: today-30d, toDate: today+7d, includeCompleted: false })` for each active tenant with the flag on. Buckets results into **overdue** (`due_date < today`), **today** (`= today`), and **upcoming** (`> today`, `≤ today+7d`). The 7-day rolling horizon (vs a Sun-anchored week) keeps the digest predictable: every day shows today + the next 6 days, no shrinking-window oddity on Fri/Sat. All date comparisons are anchored to America/Bogota.
- **Dedup**: queries `activity_log` for `action = 'daily_digest_sent'` matching `details->>date = today` — one row per recipient (`details.to`), and recipients already served are skipped (`pendingDigestRecipients`). Sends are independent: a retry only reaches those who are missing.
- **No-op when empty**: if there are no pending tasks in any bucket, logs `daily_digest_skipped` and sends nothing.
- **Free-form, not template**: uses `sendWhatsAppMessage()` (text). Requires the 24h WhatsApp customer-service window to be open **for each recipient** (each one needs their own `#ventana`). If Meta returns out-of-window error, logs `daily_digest_failed` and continues — no fallback template is configured. Caveat: Meta usually accepts an out-of-window send with 2xx and drops it silently, so a closed window often looks like a success. Workaround in use: a phone shortcut sends the keyword `#ventana` each morning before 8am; the webhook recognizes the exact keyword (`lib/keepalive.ts`), logs `window_keepalive` and returns — no reply, no typing indicator, no model call, not stored in conversation memory — so opening the window costs nothing.
- **Auth**: cron endpoint requires `Authorization: Bearer <CRON_SECRET>` (same secret as `/api/cron/check-deals`).
- **Required tenant config**: `daily_digest_enabled = true`, `whatsapp_phone_id`, `whatsapp_token`, `owner_number`. Tenants without the flag (or missing credentials) are filtered out at the query level.
- **Automatic follow-ups section**: when the tenant's outbound channel has `followups_enabled` and `WA_OUTBOUND_MODE` ≠ `off` (and it isn't a Sunday or holiday), the digest lists today's `wa_followups` that will go out at 10 a. m. and those that will be skipped (no mobile, opted out, outside the allowlist — predicted from stored data; the send re-validates with fresh data). Those tasks are removed from "Hoy"/"Vencidas" so they don't appear twice. The section fails open: the digest goes out without it.
- **Unsent proposals section** (`lib/unsent-proposals.ts`): proposals the agent generated (`proposal_generated`, last 14 days, before today) with no later `proposal_email_synced` for the same contact or deal — i.e. not yet emailed with the HubSpot proposal template, so no deal move and no follow-up task. Listed once per contact with the date of the first unsent version; generations without contact and deal are ignored (nothing to match). It alone is enough to send the digest. Fails open.

### Two numbers: agent and outbound channel (`lib/outbound/`)

A tenant can have **two WhatsApp numbers** with opposite roles:

| | Agent number | Outbound channel |
|---|---|---|
| What | The bot the commercial talks to to run HubSpot | The commercial's **own** WhatsApp, connected to Kapso by coexistence (possibly in a different Kapso project) |
| Config | `tenants.whatsapp_*` | `tenant_outbound_channels` (one row per tenant): `api_key` (masked in the panel), `phone_number_id`, `display_phone`, `sender_label`, `webhook_secret` (masked), follow-up template name/lang/params, `opt_out_button_index`, `followups_enabled`, `virtual_visits_enabled`, `surgeries_enabled` + `surgery_template_*` / `surgery_image_url`, `recipient_exclusions` |
| Direction | In and out (conversation) | **Out only**: templates to doctors/contacts (button taps come back as events, never to the agent) |
| Webhook | `/api/webhook` → agent | `/api/webhook/kapso-outbound` → **never** the agent |

Client data (template names and texts, the commercial's name, exclusion rules such as the tenant's own company) lives in those rows, never in code: notes say "desde el número de {sender_label}".

**Send gate — `WA_OUTBOUND_MODE`** (`lib/outbound/mode.ts`, `sender.ts`; default `off`): `off` sends nothing and hides the tools · `dry_run` never calls Kapso **nor writes to HubSpot or `wa_followups`**, only logs `wa_outbound_dry_run` (the agent reports it as "Modo prueba", not as an error) · `sandbox` sends **text** describing the template (the Kapso sandbox has no templates) through `WA_OUTBOUND_SANDBOX_PHONE_ID`, only to `WA_OUTBOUND_ALLOWLIST` (sandbox sessions allow one registered number) — it **does** complete tasks and write notes (prefixed `[Sandbox]`), so test with test contacts · `live` sends real templates; a non-empty allowlist restricts recipients. A recipient blocked by the allowlist leaves the follow-up `scheduled`. `sendOutbound` is the only code that talks to Kapso for this channel; it uses the documented proxy `KAPSO_PROXY_BASE` (`api.kapso.ai/meta/whatsapp/v24.0`) via `WhatsAppCreds.baseUrl`, while the agent's Kapso path keeps `KAPSO_BASE`.

**Strict HubSpot client** (`lib/outbound/hubspot-client.ts`): `HubSpotAdapter` swallows 403s on tasks/notes and returns a fake "done" so the chat keeps going; for an automatic flow that would mark an open task as closed. `HubSpotOutboundClient` never simulates success: a 403 throws `HubSpotScopeError` with the missing scopes. Use it for anything the outbound flows write.

**Flow 1 — automatic proposal follow-up** (`followups.ts`, cron `/api/cron/send-followups` at **15:00 UTC = 10 a. m. Bogotá**, two hours after the digest so the commercial can cancel; manual call with the same Bearer and optional `?tenant=`; does nothing on Sundays or Colombian holidays). Per due `wa_followups` row: atomic claim (`scheduled → sending`) + Upstash lock per task → re-read the task (not `NOT_STARTED` or 404 → `skipped`) → mobile `+573XXXXXXXXX` re-read from the contact + opt-out list (fail → `skipped`, task stays open) → template with first name/company → Kapso accepted: `sent` + `wamid` **first**, then task `COMPLETED` + note on contact and deal; HubSpot errors after the send go to `hubspot_error` and a notice, never a resend · Kapso rejected: `failed`, task untouched, notice. A row left in `sending` (process died after the send) is never retried automatically: at most one message. Rows overdue > 72 h → `skipped: stale`. Within a 45 s budget; leftovers stay `scheduled`. Notices go to every notification recipient through the **agent number** (`notifyViaAgent`, needs the 24 h window with each) and are saved in each one's conversation memory. Tools `list_followups` / `cancel_followup` (prompt block `followupsContext`) let the commercial say "no envíes el de X"; cancelling leaves the task open.

**Flow 2 — on-demand virtual visit** (`virtual-visit.ts`, catalogue `wa_content_pieces` with public Storage `image_url`, `template_params` and `body_preview` for the preview text). Tools `list_content_pieces`, `prepare_virtual_visit` (≤ 10 contacts; re-reads them from HubSpot; drops no-mobile, opted-out, excluded, outside-allowlist; stores the preview in Redis `wa:vv:{tenant}:{uuid}`, TTL 30 min, bound to tenant + requester + **turn id**) and `send_virtual_visit` (takes only the `preview_id`; rejects unknown/expired ids, other requesters and **a preview created in the same turn** — a user message, the "sí", must come in between; consumes it with GETDEL). Sends the image-header template and writes a note per contact. Without Upstash the flow refuses (fail-closed). Prompt block `virtualVisitContext`: the preview shown to the commercial is short (piece, recipients as name · company, exclusions only if any, an "Ojo" line only when a recipient looks wrong); the piece text (`body_preview`) is shown only on request. Recipients who got the same piece in the last 30 days (`VV_REPEAT_DAYS`, matched by phone in `wa_outbound_messages`, failed sends ignored) carry `already_sent_on` and are flagged in the preview, not excluded: the commercial decides. If that lookup fails the preview goes on and says so.

**Flow 3 — surgery confirmation** (`surgery.ts`, table `wa_surgery_confirmations`). The commercial forwards a surgery order (text, photo or PDF) to the agent; the agent messages the surgeon from the commercial's number asking them to accept the material, and the surgeon's answer is the **evidence**. Offered only when `surgeries_enabled` and `surgery_template_name` are set (`surgeriesReady`). Tools: `prepare_surgery_confirmation` (one per surgery; Redis `wa:sx:{tenant}:{uuid}`, same 30 min / new-turn / single-use rules as flow 2), `send_surgery_confirmation`, `list_surgery_confirmations` (30 days), `record_surgery_confirmation` (the surgeon accepted by writing, not tapping). Prompt block `surgeryContext`.
- **Patient data**: only the name leaves the order. `cleanSurgeryInput` rejects digits in the patient and document/phone-like numbers elsewhere (WhatsApp's policy forbids ID numbers; health data is sensitive under Colombian law). The surgeon's mobile comes **only** from the CRM contact: the phone on an order is the patient's.
- **Greeting**: the template's `doctor` variable is the treatment (`Dr.`/`Dra.`, chosen by the agent, which asks when the first name is ambiguous) plus the **first surname** from the CRM (`firstSurname`, keeps particles: "De la Hoz"). A single unit is dropped from the material (`dropSingleQuantity`: "sustituto óseo (cantidad 1)" → "sustituto óseo"); volumes stay. The material starts with a capital letter (`capitalizeFirst`; only the first letter changes, so "DBM" or "cc" stay as written).
- **Orders are not stored** (`lib/patient-data.ts`, only when `surgeriesReady`): a forwarded order reaches the model in full but `activity_log` and `conversation_messages` keep `ORDER_PLACEHOLDER` instead of its text. `looksLikeSurgeryOrder` (long number + clinical word) decides before saving; if it misses, calling `prepare_surgery_confirmation` in that turn replaces the rows already saved (both use the turn id as row id). Next turns rely on the agent's own reply, which must carry what it extracted. PDF file names are saved with long numbers masked.
- **Template**: category *Utility*, two quick-reply buttons in fixed positions (`SURGERY_BUTTONS`: 0 = confirms, 1 = has a question). A promotional header image would make Meta treat it as Marketing, with its per-user limits (131049); `surgery_image_url` exists only for a template approved with an image header.
- **Evidence**: the row is inserted **before** sending (no row → no send), and its id travels in the button payload (`ZAGENT_SX_OK:<id>`), so a tap is tied to that surgery. The tap must come from the number the message was sent to. `confirmed` is final; the first confirmation writes the HubSpot note and notifies the requester + notification recipients. Notes say whether it was the button or a manual record. No note on send.
- **The surgeon writes instead of tapping**: the text is neither read nor stored; the surgery goes to `replied` and the commercial is told once (7-day window). Writing never counts as accepting.

**Outbound webhook** (`app/api/webhook/kapso-outbound`, `webhook-events.ts`): Kapso-format events. Auth = `X-Webhook-Signature` (hex HMAC-SHA256 of the raw body) with the channel's `webhook_secret`, found by the payload's `phone_number_id` (sandbox: `WA_OUTBOUND_SANDBOX_WEBHOOK_SECRET`). Dedup by `X-Idempotency-Key` in Redis (not `message.id`). Handles single and batched (`batch: true, data[]`) deliveries. `delivered`/`read`/`failed` update `wa_outbound_messages` by `wamid` (status never moves backwards). A `failed` follow-up **reopens the task** (`NOT_STARTED`, original date), adds a note and notifies the owner; a `failed` virtual visit adds a "no se entregó" note on the contact (the send already left an "enviada" one) and notifies whoever requested it plus the notification recipients, with the 24 h wait for Meta's per-user marketing limit (131049, `retryAdvice`); Meta 131050 / Kapso `marketing_preference_stopped` also add an opt-out. Incoming messages and echoes of what the commercial types in the Business app (`kapso.origin = business_app`) are **only logged as metadata — never the text** (coexistence forwards all of the commercial's chats) — and never answered. Opt-outs (`wa_opt_outs`, `active` + `sequence`): the template's quick-reply button carries the payload `ZAGENT_OPT_OUT`; `whatsapp.contact.marketing_preference_changed` applies `stopped`/`resumed` in sequence order, and `resumed` never lifts a button opt-out. A **new** opt-out (button or preference; not a repeated tap) writes a note on the HubSpot contact of the last message sent to that number and notifies the notification recipients (`announceOptOut`); if the note fails the opt-out stands and the notice says there is no note.

Tables: `tenant_outbound_channels`, `wa_followups`, `wa_outbound_messages`, `wa_opt_outs`, `wa_content_pieces` (migration `20261206000001_add_outbound_channel.sql`), `wa_surgery_confirmations` (`20261219000001_add_surgery_confirmations.sql`). Admin: `/api/admin/tenants/[id]/outbound-channel` (GET/PUT, masked secrets, `dropUnchangedFields`) and `/content-pieces` (GET); panel section `app/admin/OutboundChannelSection.tsx`.

### Rate limiting (`lib/ratelimit.ts`)

Uses `@upstash/ratelimit` + `@upstash/redis`. Two limiters:
- `webhookLimiter` — 60 msg/min keyed by `phone_number_id`.
- `adminAuthLimiter` — 5 attempts/5min keyed by client IP (anti brute-force).

If `UPSTASH_REDIS_REST_URL`/`_TOKEN` are not set, `checkLimit` fails-open (dev convenience). **In production these MUST be configured.**

### Supabase client

`lib/supabase.ts` exports only `createAdminClient()` — uses the `SUPABASE_SERVICE_ROLE_KEY` which bypasses RLS. This is intentional: all server-side operations run as admin. RLS is enabled on all tables but no row-level policies are defined yet (service_role bypasses automatically).

### Database migrations

The source of truth for schema is `supabase/migrations/` (versioned). `supabase/schema.sql` is a snapshot kept for reference. New schema changes go in a new timestamped migration file.

## Environment variables

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key (used by client SDK init in some contexts) |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key (bypasses RLS) |
| `ANTHROPIC_API_KEY` | Anthropic API key (Claude) |
| `AGENT_MODEL` | (optional) Override model name. Default: `claude-sonnet-5-6` |
| `KAPSO_WEBHOOK_SECRET` | Secret set on the Kapso webhook (kind `meta`); verifies `x-webhook-signature` (hex HMAC-SHA256) |
| `WEBHOOK_VERIFY_TOKEN` | Token Meta uses to verify the webhook on setup |
| `META_APP_SECRET` | Meta App Secret — used to verify HMAC signature on incoming webhook POSTs |
| `ADMIN_SECRET` | Shared password for the admin panel |
| `UPSTASH_REDIS_REST_URL` | Upstash Redis REST URL (rate limiting) |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token |
| `CRON_SECRET` | Bearer token Vercel Cron sends to `/api/cron/*` (check-deals, daily-tasks, send-followups) |
| `WA_OUTBOUND_MODE` | Outbound channel gate: `off` (default) \| `dry_run` \| `sandbox` \| `live` |
| `WA_OUTBOUND_ALLOWLIST` | (optional) Comma-separated numbers allowed to receive outbound messages. Required in `sandbox`; restricts `live` when set |
| `WA_OUTBOUND_SANDBOX_PHONE_ID` | `phone_number_id` of the Kapso sandbox number (`sandbox` mode) |
| `WA_OUTBOUND_SANDBOX_API_KEY` | (optional) Kapso API key for the sandbox; defaults to the channel's `api_key` |
| `WA_OUTBOUND_SANDBOX_WEBHOOK_SECRET` | `secret_key` of the sandbox webhook pointing at `/api/webhook/kapso-outbound` |

## Key constraints

- **WhatsApp API version**: pinned via `GRAPH_API_VERSION` constant in `lib/whatsapp.ts` (currently `v22.0`) — bump when upgrading the Meta API version.
- **Webhook signature**: incoming POSTs to `/api/webhook` are verified either as Kapso (`x-webhook-signature`, hex HMAC-SHA256 with `KAPSO_WEBHOOK_SECRET`) or as Meta (`x-hub-signature-256`, `sha256=` + HMAC with `META_APP_SECRET`). Invalid or missing signatures return 403.
- **WhatsApp channel**: `tenant.whatsapp_provider` = `meta` (Graph API, Bearer token) or `kapso` (`https://app.kapso.ai/api/meta/{v}`, `X-API-Key`). `whatsapp_token` holds the Meta token or the Kapso project API key. Same request bodies either way (`lib/whatsapp.ts`).
- **Contact/company write rules** live in `lib/crm/contact-rules.ts` (phones → Móvil/Teléfono in +57 format, 7-digit landlines rejected, names, cities, especialidad list, company names). `createContact`/`createCompany` return `possible_duplicate` instead of creating when a likely duplicate exists; the agent must ask the user and retry with `allow_duplicate`.
- **Voice notes are not transcribed** (Claude has no audio input and the project uses no other AI provider): the agent asks the user to dictate with the keyboard microphone.
- **Agent tool set**: tools are defined statically in `TOOLS` array in `lib/agent.ts`. Adding a new CRM action requires adding both a tool definition there and a case in the switch.
- **Conversation memory**: recent textual turns (last 12 / 6h) are reinjected per conversation — see [Conversation memory](#conversation-memory-libconversationts). Intermediate `tool_calls` are not stored; real `task_id`s are carried forward via `metadata.tasks` so confirmations ("Sí") complete deterministically.
- **Outbound channel**: never route anything from the commercial's number to the agent, never store the text of messages received there, and never write to HubSpot from an automatic flow with `HubSpotAdapter` (it fakes success on 403) — use `HubSpotOutboundClient`.
- **`maxDuration = 60`** on the webhook route — if the agent loop takes longer (e.g. many tool calls), Vercel will cut it off. Admin endpoints have `maxDuration = 30`.
- **Never log or store a raw error.** An `AxiosError` carries the request in `config`/`request`, including the auth headers (`Authorization: Bearer …` for Meta/HubSpot, `X-API-Key` for Kapso). Always pass errors through `safeError(err)` (`lib/safe-error.ts`, returns only `{ message, status, data }` with `data` clipped) before `console.*` or `activity_log`, and use `toSafeError(err)` when rethrowing from code that does HTTP (as `lib/whatsapp.ts` does).
- **The admin panel never receives a full token.** `/api/admin/tenants*` returns `whatsapp_token`/`hubspot_token` masked (`maskToken` in `lib/tenant-secrets.ts`: first 6 + "…" + last 4) via `getAllTenantsForAdmin`/`getTenantForAdmin`/`toAdminTenant`; internal code keeps using `getTenant`/`getTenantByPhone` (full tokens). On PUT, a token is only overwritten when a new value arrives — empty, `null` or the masked text keep the stored one (`dropUnchangedTokens`). The panel therefore can't clear a token; do that in the DB.
- **Security headers** are applied globally via `next.config.js` (X-Frame-Options DENY, HSTS, nosniff, restrictive Permissions-Policy).
