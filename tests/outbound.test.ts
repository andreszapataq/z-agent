import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { readFileSync } from "node:fs";
import { processFollowup, runFollowupsForTenant, handleFollowupDeliveryFailure, isAutomaticFollowup, previewFollowups, type FollowupDeps } from "../lib/outbound/followups";
import { sendOutbound, OutboundSendError, type SenderDeps, type Transport } from "../lib/outbound/sender";
import { prepareVirtualVisit, sendVirtualVisit, type VirtualVisitDeps } from "../lib/outbound/virtual-visit";
import { handleKapsoEvent, parseKapsoDeliveries, phoneNumberIdOf, decideMarketingPreference, OPT_OUT_NOTE, type WebhookDeps } from "../lib/outbound/webhook-events";
import { HubSpotOutboundClient, HubSpotScopeError, missingScopesFrom, type HttpLike } from "../lib/outbound/hubspot-client";
import { HubSpotAdapter } from "../lib/crm/hubspot";
import { memorySurgeries } from "./helpers/surgeries";
import { memoryKv } from "../lib/outbound/kv";
import { followupDueDate, isNoSendDay, isSundayInBogota, noSendReason } from "../lib/outbound/schedule";
import { colombianHolidays, easterSunday } from "../lib/outbound/holidays-co";
import { buildTemplateParams, exclusionReason, pickWhatsAppMobile, toWhatsAppMobile } from "../lib/outbound/recipients";
import { getOutboundMode, getAllowlist, isAllowedRecipient } from "../lib/outbound/mode";
import { buildTemplatePayload, verifyHmacHexSignature } from "../lib/whatsapp";
import { OPT_OUT_PAYLOAD, type ContentPiece, type FollowupRow, type OutboundChannel, type OutboundMessageRow } from "../lib/outbound/types";

// Todo es ficticio: tenant, números (+57300000000X), IDs y plantillas.

const TENANT = "tenant-demo";
const NOW = new Date("2026-12-07T15:05:00Z"); // lunes 10:05 a. m. Bogotá

const CHANNEL: OutboundChannel = {
  tenant_id: TENANT,
  provider: "kapso",
  api_key: "key" + "_demo_0000000000000000",
  phone_number_id: "100000000000001",
  display_phone: "+57 300 000 0000",
  sender_label: "Comercial Demo",
  webhook_secret: "whsec" + "_demo",
  followup_template_name: "seguimiento_demo",
  followup_template_lang: "es",
  followup_template_params: ["first_name", "company"],
  opt_out_button_index: 1,
  followups_enabled: true,
  virtual_visits_enabled: true,
  surgeries_enabled: true,
  surgery_template_name: "cirugia_demo",
  surgery_template_lang: "es",
  surgery_template_params: ["doctor", "patient", "material"],
  surgery_image_url: null,
  recipient_exclusions: { companies: ["Empresa Propia Demo"], keywords: ["veterinari"] },
};

function row(over: Partial<FollowupRow> = {}): FollowupRow {
  return {
    id: crypto.randomUUID(),
    tenant_id: TENANT,
    hubspot_task_id: "9001",
    contact_id: "501",
    deal_id: "701",
    phone: "+573000000001",
    first_name: "Ana",
    company: "Clínica Ficticia",
    due_at: "2026-12-07T14:00:00.000Z",
    status: "scheduled",
    attempts: 0,
    ...over,
  };
}

type Call = { fn: string; args: unknown[] };

function fakeFollowupWorld(rows: FollowupRow[], opts: { taskStatus?: Record<string, string | null>; contacts?: Record<string, { firstName?: string; mobile?: string; phone?: string; company?: string }>; optedOut?: string[]; sendImpl?: FollowupDeps["send"]; mode?: FollowupDeps["mode"] } = {}) {
  const db = new Map(rows.map((r) => [r.id, { ...r }]));
  const calls: Call[] = [];
  const notices: string[] = [];
  const logs: Array<{ action: string; details: Record<string, unknown> }> = [];
  const outbound: OutboundMessageRow[] = [];
  const optedOut = new Set(opts.optedOut || []);
  let sends = 0;
  const deps: FollowupDeps = {
    now: () => NOW,
    mode: opts.mode ?? "live",
    repo: {
      async listDue(tenantId, untilIso, limit) {
        return [...db.values()]
          .filter((r) => r.tenant_id === tenantId && r.status === "scheduled" && r.due_at <= untilIso)
          .sort((a, b) => a.due_at.localeCompare(b.due_at))
          .slice(0, limit)
          .map((r) => ({ ...r }));
      },
      async claim(id, attempts) {
        const r = db.get(id);
        if (!r || r.status !== "scheduled") return false;
        r.status = "sending";
        r.attempts = attempts;
        return true;
      },
      async update(id, patch) {
        Object.assign(db.get(id)!, patch);
      },
      async listScheduled() {
        return [];
      },
      async cancel() {
        return null;
      },
      async findByWamid(w) {
        return [...db.values()].find((r) => r.wamid === w) || null;
      },
    },
    optOuts: {
      async isOptedOut(_t, phone) {
        return optedOut.has(phone.replace(/\D/g, ""));
      },
      async add(_t, phone) {
        const p = phone.replace(/\D/g, "");
        const isNew = !optedOut.has(p);
        optedOut.add(p);
        return isNew;
      },
    },
    outbound: {
      async insert(r) {
        outbound.push(r);
      },
    },
    hubspot: {
      async getTask(id) {
        calls.push({ fn: "getTask", args: [id] });
        const st = opts.taskStatus && id in opts.taskStatus ? opts.taskStatus[id] : "NOT_STARTED";
        return st === null ? null : { id, status: st };
      },
      async setTaskStatus(id, status) {
        calls.push({ fn: "setTaskStatus", args: [id, status] });
      },
      async createNote(input) {
        calls.push({ fn: "createNote", args: [input] });
        return "note-1";
      },
      async getContact(id) {
        calls.push({ fn: "getContact", args: [id] });
        const c = opts.contacts?.[id] ?? { firstName: "Ana", mobile: "+573000000001", company: "Clínica Ficticia" };
        return { id, ...c };
      },
    },
    kv: memoryKv(),
    send:
      opts.sendImpl ??
      (async () => {
        sends++;
        return { status: "sent", wamid: `wamid.TEST${sends}`, mode: "live" };
      }),
    notifyOwner: async (text) => {
      notices.push(text);
    },
    log: async (action, details) => {
      logs.push({ action, details });
    },
  };
  return { db, deps, calls, notices, logs, outbound, optedOut, sendCount: () => sends };
}

const writes = (calls: Call[]) => calls.filter((c) => c.fn === "setTaskStatus" || c.fn === "createNote");

// ------------------------------------------------------------
// Flujo 1: seguimientos
// ------------------------------------------------------------

test("selección: solo procesa los scheduled vencidos del tenant; no toca futuros, ya enviados ni de otro tenant", async () => {
  const due = row({ hubspot_task_id: "1" });
  const future = row({ hubspot_task_id: "2", due_at: "2026-12-08T14:00:00.000Z" });
  const sent = row({ hubspot_task_id: "3", status: "sent" });
  const other = row({ hubspot_task_id: "4", tenant_id: "otro-tenant" });
  const w = fakeFollowupWorld([due, future, sent, other]);
  const summary = await runFollowupsForTenant(CHANNEL, w.deps, { deadline: Date.now() + 10_000 });
  assert.equal(summary.due, 1);
  assert.equal(summary.sent, 1);
  assert.equal(w.db.get(due.id)!.status, "sent");
  assert.equal(w.db.get(future.id)!.status, "scheduled");
  assert.equal(w.db.get(other.id)!.status, "scheduled");
  assert.equal(w.sendCount(), 1);
});

test("envío correcto: guarda wamid, completa la tarea y deja nota en contacto y negocio", async () => {
  const r = row();
  const w = fakeFollowupWorld([r]);
  const out = await processFollowup(r, CHANNEL, w.deps);
  assert.equal(out.result, "sent");
  const saved = w.db.get(r.id)!;
  assert.equal(saved.status, "sent");
  assert.equal(saved.wamid, "wamid.TEST1");
  assert.deepEqual(w.calls.find((c) => c.fn === "setTaskStatus")!.args, ["9001", "COMPLETED"]);
  const note = w.calls.find((c) => c.fn === "createNote")!.args[0] as { contactId: string; dealId: string; body: string };
  assert.equal(note.contactId, "501");
  assert.equal(note.dealId, "701");
  assert.match(note.body, /desde el número de Comercial Demo · plantilla seguimiento_demo$/);
  assert.doesNotMatch(note.body, /wamid/);
  assert.equal(w.outbound[0].wamid, "wamid.TEST1");
  assert.equal(w.notices.length, 0);
});

test("tarea ya completada en HubSpot: skipped, sin envío ni escrituras", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], { taskStatus: { "9001": "COMPLETED" } });
  const out = await processFollowup(r, CHANNEL, w.deps);
  assert.deepEqual(out, { result: "skipped", reason: "task_completed" });
  assert.equal(w.sendCount(), 0);
  assert.equal(writes(w.calls).length, 0);
  assert.equal(w.db.get(r.id)!.status, "skipped");
});

test("tarea borrada (404): skipped task_not_found", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], { taskStatus: { "9001": null } });
  assert.deepEqual(await processFollowup(r, CHANNEL, w.deps), { result: "skipped", reason: "task_not_found" });
});

test("sin celular (solo fijo): skipped no_mobile, la tarea queda abierta", async () => {
  const r = row({ phone: null });
  const w = fakeFollowupWorld([r], { contacts: { "501": { firstName: "Ana", phone: "+576010000000", company: "Clínica Ficticia" } } });
  const out = await processFollowup(r, CHANNEL, w.deps);
  assert.deepEqual(out, { result: "skipped", reason: "no_mobile" });
  assert.equal(w.sendCount(), 0);
  assert.equal(writes(w.calls).length, 0, "no completa la tarea");
});

test("contacto con baja: skipped opted_out, sin envío", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], { optedOut: ["573000000001"] });
  assert.deepEqual(await processFollowup(r, CHANNEL, w.deps), { result: "skipped", reason: "opted_out" });
  assert.equal(w.sendCount(), 0);
});

test("fallo de Kapso: failed, la tarea NO se completa y se avisa al comercial", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], {
    sendImpl: async () => {
      throw new OutboundSendError({ code: 132001, message: "template does not exist" }, 400);
    },
  });
  const out = await processFollowup(r, CHANNEL, w.deps);
  assert.equal(out.result, "failed");
  assert.equal(w.db.get(r.id)!.status, "failed");
  assert.match(String(w.db.get(r.id)!.error), /plantilla no existe/);
  assert.equal(writes(w.calls).length, 0, "no toca HubSpot");
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0], /La tarea sigue abierta/);
});

test("fallo de Kapso por baja de marketing: además agrega el número a la lista de bajas", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], {
    sendImpl: async () => {
      throw new OutboundSendError({ code: "marketing_preference_stopped", message: "stopped" }, 422);
    },
  });
  await processFollowup(r, CHANNEL, w.deps);
  assert.ok(w.optedOut.has("573000000001"));
});

test("doble ejecución: la segunda corrida no reenvía (lock + reclamo en Supabase)", async () => {
  const r = row();
  const w = fakeFollowupWorld([r]);
  const [a, b] = await Promise.all([processFollowup(r, CHANNEL, w.deps), processFollowup(r, CHANNEL, w.deps)]);
  assert.deepEqual([a.result, b.result].sort(), ["busy", "sent"]);
  // Reintento posterior, con el lock ya vencido: el reclamo lo impide.
  (w.deps.kv as ReturnType<typeof memoryKv>).data.clear();
  assert.deepEqual(await processFollowup(r, CHANNEL, w.deps), { result: "busy" });
  assert.equal(w.sendCount(), 1);
});

test("dry_run: no cambia wa_followups ni HubSpot", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], { mode: "dry_run", sendImpl: async () => ({ status: "dry_run" }) });
  const out = await processFollowup(r, CHANNEL, w.deps);
  assert.equal(out.result, "dry_run");
  assert.equal(w.db.get(r.id)!.status, "scheduled");
  assert.equal(writes(w.calls).length, 0);
});

test("fuera de la lista permitida: queda scheduled (no se consume)", async () => {
  const r = row();
  const w = fakeFollowupWorld([r], { sendImpl: async () => ({ status: "blocked", reason: "not_in_allowlist" }) });
  assert.deepEqual(await processFollowup(r, CHANNEL, w.deps), { result: "held", reason: "not_in_allowlist" });
  assert.equal(w.db.get(r.id)!.status, "scheduled");
});

test("seguimiento vencido hace más de 72 h: skipped stale sin consultar HubSpot", async () => {
  const r = row({ due_at: "2026-12-03T14:00:00.000Z" });
  const w = fakeFollowupWorld([r]);
  assert.deepEqual(await processFollowup(r, CHANNEL, w.deps), { result: "skipped", reason: "stale" });
  assert.equal(w.calls.length, 0);
});

test("fallo reportado después por Meta: reabre la tarea, deja nota y avisa", async () => {
  const r = row({ status: "sent", wamid: "wamid.LATE" });
  const w = fakeFollowupWorld([r]);
  await handleFollowupDeliveryFailure(r, "el número no tiene WhatsApp", w.deps);
  assert.deepEqual(w.calls.find((c) => c.fn === "setTaskStatus")!.args, ["9001", "NOT_STARTED"]);
  assert.match((w.calls.find((c) => c.fn === "createNote")!.args[0] as { body: string }).body, /^El WhatsApp de seguimiento no se entregó: [^·]+$/);
  assert.equal(w.db.get(r.id)!.status, "failed");
  assert.match(w.notices[0], /Reabrí la tarea/);
});

test("calendario: el domingo no hay seguimientos; lo del domingo vence el lunes", () => {
  assert.equal(followupDueDate(new Date("2026-12-05T12:00:00Z")), "2026-12-05"); // sábado → sábado
  assert.equal(followupDueDate(new Date("2026-12-06T12:00:00Z")), "2026-12-07"); // domingo → lunes
  assert.equal(followupDueDate(new Date("2026-12-07T12:00:00Z")), "2026-12-07"); // lunes → lunes
  assert.equal(isSundayInBogota(new Date("2026-12-07T03:00:00Z")), true); // domingo 10 p. m. en Bogotá
});

test("calendario: festivos de Colombia; lo de un festivo vence el siguiente día de envío", () => {
  assert.equal(followupDueDate(new Date("2026-12-08T12:00:00Z")), "2026-12-09"); // Inmaculada (martes) → miércoles
  assert.equal(followupDueDate(new Date("2026-12-24T12:00:00Z")), "2026-12-24"); // 24-dic no es festivo
  assert.equal(followupDueDate(new Date("2026-12-25T12:00:00Z")), "2026-12-26"); // Navidad (viernes) → sábado
  assert.equal(followupDueDate(new Date("2027-01-01T12:00:00Z")), "2027-01-02"); // Año Nuevo (viernes) → sábado
  assert.equal(followupDueDate(new Date("2027-01-10T12:00:00Z")), "2027-01-12"); // domingo + lunes de Reyes (11-ene) → martes
  assert.equal(noSendReason(new Date("2026-12-08T15:00:00Z")), "festivo");
  assert.equal(noSendReason(new Date("2026-12-06T15:00:00Z")), "domingo");
  assert.equal(noSendReason(new Date("2026-12-09T15:00:00Z")), null);
  assert.equal(isNoSendDay(new Date("2026-12-26T15:00:00Z")), false); // sábado sí envía
});

test("festivos: Pascua y Ley Emiliani", () => {
  assert.equal(easterSunday(2026).toISOString().slice(0, 10), "2026-04-05");
  assert.equal(easterSunday(2027).toISOString().slice(0, 10), "2027-03-28");
  const h2026 = colombianHolidays(2026);
  for (const d of ["2026-01-01", "2026-01-12", "2026-03-23", "2026-04-02", "2026-04-03", "2026-05-01", "2026-05-18", "2026-06-08", "2026-06-15", "2026-06-29", "2026-07-20", "2026-08-07", "2026-08-17", "2026-10-12", "2026-11-02", "2026-11-16", "2026-12-08", "2026-12-25"]) {
    assert.ok(h2026.has(d), d);
  }
  assert.equal(h2026.size, 18);
});

test("resumen: predice los que salen y los que se saltan", async () => {
  const ok = row({ hubspot_task_id: "1" });
  const noPhone = row({ hubspot_task_id: "2", phone: null });
  const baja = row({ hubspot_task_id: "3", phone: "+573000000003" });
  const p = await previewFollowups([ok, noPhone, baja], {
    mode: "live",
    allowlist: new Set(),
    optOuts: { isOptedOut: async (_t, ph) => ph === "+573000000003" },
  });
  assert.equal(p.willSend.length, 1);
  assert.deepEqual(p.willSkip.map((s) => s.reason), ["sin celular", "se dio de baja"]);
});

// ------------------------------------------------------------
// Envío según WA_OUTBOUND_MODE
// ------------------------------------------------------------

function fakeTransport() {
  const sent: Array<{ kind: string; to: string; phoneId: string; body: unknown }> = [];
  const t: Transport = {
    async sendTemplate(creds, to, template) {
      sent.push({ kind: "template", to, phoneId: creds.phoneId, body: template });
      return "wamid.T";
    },
    async sendText(creds, to, text) {
      sent.push({ kind: "text", to, phoneId: creds.phoneId, body: text });
      return "wamid.S";
    },
  };
  return { t, sent };
}

const TEMPLATE = { name: "seguimiento_demo", lang: "es", body: [{ text: "Ana" }, { text: "Clínica Ficticia" }] };

function senderDeps(mode: SenderDeps["mode"], allow: string[] = [], transport?: Transport): SenderDeps & { logs: string[] } {
  const logs: string[] = [];
  return {
    mode,
    allowlist: new Set(allow),
    sandbox: { phoneId: "200000000000002", apiKey: null },
    transport: transport ?? fakeTransport().t,
    log: async (a) => {
      logs.push(a);
    },
    logs,
  };
}

test("modo off y dry_run: nunca llaman a Kapso", async () => {
  const { t, sent } = fakeTransport();
  assert.deepEqual(await sendOutbound({ channel: CHANNEL, to: "+573000000001", kind: "followup", template: TEMPLATE }, senderDeps("off", [], t)), { status: "blocked", reason: "mode_off" });
  const d = senderDeps("dry_run", [], t);
  assert.deepEqual(await sendOutbound({ channel: CHANNEL, to: "+573000000001", kind: "followup", template: TEMPLATE }, d), { status: "dry_run" });
  assert.equal(sent.length, 0);
  assert.deepEqual(d.logs, ["wa_outbound_dry_run"]);
});

test("sandbox: texto por el número sandbox, solo a la lista permitida", async () => {
  const { t, sent } = fakeTransport();
  const deps = senderDeps("sandbox", ["573000000001"], t);
  const ok = await sendOutbound({ channel: CHANNEL, to: "+573000000001", kind: "followup", template: TEMPLATE }, deps);
  assert.deepEqual(ok, { status: "sent", wamid: "wamid.S", mode: "sandbox" });
  assert.equal(sent[0].kind, "text");
  assert.equal(sent[0].phoneId, "200000000000002");
  const blocked = await sendOutbound({ channel: CHANNEL, to: "+573000000009", kind: "followup", template: TEMPLATE }, deps);
  assert.deepEqual(blocked, { status: "blocked", reason: "not_in_allowlist" });
  assert.equal(sent.length, 1);
});

test("live: plantilla por el número del canal; con lista, solo a esos números", async () => {
  const { t, sent } = fakeTransport();
  assert.equal((await sendOutbound({ channel: CHANNEL, to: "+573000000001", kind: "followup", template: TEMPLATE }, senderDeps("live", [], t))).status, "sent");
  assert.equal(sent[0].kind, "template");
  assert.equal(sent[0].phoneId, CHANNEL.phone_number_id);
  const r = await sendOutbound({ channel: CHANNEL, to: "+573000000002", kind: "followup", template: TEMPLATE }, senderDeps("live", ["573000000001"], t));
  assert.deepEqual(r, { status: "blocked", reason: "not_in_allowlist" });
});

test("live: el error de la API se traduce y no lleva cabeceras", async () => {
  const transport: Transport = {
    async sendTemplate() {
      const err = Object.assign(new Error("Request failed with status code 400"), {
        response: { status: 400, data: { error: { code: 131026, message: "Message undeliverable" } } },
      });
      throw err;
    },
    async sendText() {
      return null;
    },
  };
  await assert.rejects(
    sendOutbound({ channel: CHANNEL, to: "+573000000001", kind: "followup", template: TEMPLATE }, senderDeps("live", [], transport)),
    (e: unknown) => e instanceof OutboundSendError && /no tiene WhatsApp/.test(e.message) && !JSON.stringify(e).includes(CHANNEL.api_key!)
  );
});

test("WA_OUTBOUND_MODE y lista: valores desconocidos = off; sandbox con lista vacía no envía a nadie", () => {
  assert.equal(getOutboundMode({}), "off");
  assert.equal(getOutboundMode({ WA_OUTBOUND_MODE: "LIVE" }), "live");
  assert.equal(getOutboundMode({ WA_OUTBOUND_MODE: "prod" }), "off");
  assert.deepEqual([...getAllowlist({ WA_OUTBOUND_ALLOWLIST: "+57 300 000 0001, 573000000002" })], ["573000000001", "573000000002"]);
  assert.equal(isAllowedRecipient("sandbox", "+573000000001", new Set()), false);
  assert.equal(isAllowedRecipient("live", "+573000000001", new Set()), true);
});

test("plantilla: imagen de encabezado, parámetros con nombre y payload del botón de baja", () => {
  const p = buildTemplatePayload({
    name: "pieza_demo",
    lang: "es",
    body: [{ text: "Ana", name: "nombre" }],
    headerImageUrl: "https://example.test/pieza.png",
    quickReplyPayloads: [{ index: 1, payload: OPT_OUT_PAYLOAD }],
  });
  assert.deepEqual(p, {
    name: "pieza_demo",
    language: { code: "es" },
    components: [
      { type: "header", parameters: [{ type: "image", image: { link: "https://example.test/pieza.png" } }] },
      { type: "body", parameters: [{ type: "text", text: "Ana", parameter_name: "nombre" }] },
      { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: OPT_OUT_PAYLOAD }] },
    ],
  });
});

test("destinatarios: celular +57 de 10 dígitos, exclusiones y variables obligatorias", () => {
  assert.equal(toWhatsAppMobile("300 000 0001"), "+573000000001");
  assert.equal(toWhatsAppMobile("+576010000000"), null);
  assert.equal(toWhatsAppMobile("+13055550100"), null);
  assert.equal(pickWhatsAppMobile(null, "3000000002"), "+573000000002");
  assert.match(String(exclusionReason({ company: "EMPRESA PROPIA DEMO Sede Norte" }, CHANNEL.recipient_exclusions)), /empresa excluida/);
  assert.match(String(exclusionReason({ jobtitle: "Médico Veterinario" }, CHANNEL.recipient_exclusions)), /excluido/);
  assert.equal(exclusionReason({ company: "Clínica Ficticia", jobtitle: "Ortopedista" }, CHANNEL.recipient_exclusions), null);
  assert.deepEqual(buildTemplateParams(["first_name", "company"], { first_name: "Ana", company: "" }), { ok: false, missing: "company" });
});

// ------------------------------------------------------------
// HubSpot: PATCH de tareas contra un mock
// ------------------------------------------------------------

function fakeHttp(handler: (method: string, url: string, body?: unknown) => unknown): HttpLike & { calls: Array<{ method: string; url: string; body?: unknown }> } {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const run = async (method: string, url: string, body?: unknown) => {
    calls.push({ method, url, body });
    return { data: handler(method, url, body) } as { data: never };
  };
  return {
    calls,
    get: (url) => run("GET", url),
    post: (url, body) => run("POST", url, body),
    patch: (url, body) => run("PATCH", url, body),
  };
}

test("HubSpot: completar una tarea es un PATCH de hs_task_status", async () => {
  const http = fakeHttp(() => ({ id: "9001" }));
  await new HubSpotOutboundClient(http).setTaskStatus("9001", "COMPLETED");
  assert.deepEqual(http.calls[0], { method: "PATCH", url: "/crm/v3/objects/tasks/9001", body: { properties: { hs_task_status: "COMPLETED" } } });
});

test("HubSpot: un 403 MISSING_SCOPES lanza HubSpotScopeError con los permisos (sin éxito simulado)", async () => {
  const body = {
    status: "error",
    message: "This app hasn't been granted all required scopes to make this call.",
    category: "MISSING_SCOPES",
    errors: [{ message: "One or more of the following scopes are required.", context: { requiredGranularScopes: ["crm.objects.tasks.write"] } }],
  };
  const http = fakeHttp(() => {
    throw Object.assign(new Error("Request failed with status code 403"), { response: { status: 403, data: body }, config: { headers: { Authorization: "Bearer x" } } });
  });
  await assert.rejects(new HubSpotOutboundClient(http).setTaskStatus("9001", "COMPLETED"), (e: unknown) => {
    assert.ok(e instanceof HubSpotScopeError);
    assert.deepEqual(e.missingScopes, ["crm.objects.tasks.write"]);
    return true;
  });
  assert.deepEqual(missingScopesFrom({ message: "context: {missingScopes=[a.read, b.write]}" }), ["a.read", "b.write"]);
});

test("HubSpot: tarea inexistente (404) → null", async () => {
  const http = fakeHttp(() => {
    throw Object.assign(new Error("404"), { response: { status: 404, data: {} } });
  });
  assert.equal(await new HubSpotOutboundClient(http).getTask("1"), null);
});

// ------------------------------------------------------------
// Webhook del canal de salida
// ------------------------------------------------------------

function fakeWebhook(over: Partial<WebhookDeps> = {}) {
  const logs: Array<{ action: string; details: Record<string, unknown> }> = [];
  const notices: string[] = [];
  const optOuts: string[] = [];
  const deps: WebhookDeps = {
    tenantId: TENANT,
    messages: { findByWamid: async () => null, findLatestByPhone: async () => null, update: async () => undefined },
    followups: { findByWamid: async () => null, update: async () => undefined },
    surgeries: memorySurgeries().repo,
    hubspotFor: async () => null,
    optOuts: {
      add: async (_t, p) => {
        const isNew = !optOuts.includes(p);
        if (isNew) optOuts.push(p);
        return isNew;
      },
      applyMarketingPreference: async () => ({ applied: true, newOptOut: false }),
    },
    notify: async (_t, _p, text) => {
      notices.push(text);
    },
    log: async (_t, action, details) => {
      logs.push({ action, details });
    },
    now: () => NOW,
    sleep: async () => undefined,
    ...over,
  };
  return { deps, logs, notices, optOuts };
}

test("mensaje entrante al número del comercial: no llega al agente, no se responde, solo metadatos", async () => {
  const w = fakeWebhook();
  const payload = {
    message: { id: "wamid.IN", from: "573000000005", type: "text", text: { body: "Hola doctor, ¿me llama?" }, kapso: { direction: "inbound", origin: "cloud_api" } },
    phone_number_id: CHANNEL.phone_number_id,
  };
  const r = await handleKapsoEvent({ event: "whatsapp.message.received", payload }, w.deps);
  assert.equal(r, "inbound_ignored");
  assert.equal(w.notices.length, 0);
  assert.equal(w.optOuts.length, 0);
  assert.ok(!JSON.stringify(w.logs).includes("me llama"), "no guarda el texto");
  assert.ok(!JSON.stringify(w.logs).includes("573000000005"), "número enmascarado");
  // Y el módulo del webhook no puede invocar al agente.
  for (const f of ["lib/outbound/webhook-events.ts", "lib/outbound/runtime.ts", "app/api/webhook/kapso-outbound/route.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/from\s+["'][^"']*\/agent["']/.test(src) && !src.includes("processMessage("), `${f} no importa el agente`);
  }
});

test("eco de lo que el comercial escribe desde su app (business_app): ignorado", async () => {
  const w = fakeWebhook();
  const payload = { message: { id: "wamid.ECHO", to: "573000000005", type: "text", kapso: { direction: "outbound", origin: "business_app" } } };
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.received", payload }, w.deps), "echo_ignored");
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.sent", payload }, w.deps), "echo_ignored");
  assert.equal(w.notices.length, 0);
});

test("botón de baja: agrega el número a la lista de bajas", async () => {
  const w = fakeWebhook();
  const payload = { message: { id: "wamid.BTN", from: "573000000006", type: "button", button: { payload: OPT_OUT_PAYLOAD, text: "…" }, kapso: { origin: "cloud_api" } } };
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.received", payload }, w.deps), "opt_out");
  assert.deepEqual(w.optOuts, ["573000000006"]);
});

const OPTED_OUT_ROW: OutboundMessageRow & { id: string } = {
  id: "m2", tenant_id: TENANT, kind: "followup", contact_id: "c-9", deal_id: "d-9", phone: "+573000000006", recipient_name: "Ana de Clínica Demo",
  mode: "live", wamid: "wamid.FU", status: "delivered",
};
const optOutEvent = {
  event: "whatsapp.message.received",
  payload: { message: { id: "wamid.BTN", from: "573000000006", type: "button", button: { payload: OPT_OUT_PAYLOAD, text: "…" }, kapso: { origin: "cloud_api" } } },
};

function optOutWebhook(createNote: (input: { contactId?: string | null; dealId?: string | null; body: string }) => Promise<string>, over: Partial<WebhookDeps> = {}) {
  return fakeWebhook({
    messages: { findByWamid: async () => null, findLatestByPhone: async () => ({ ...OPTED_OUT_ROW }), update: async () => undefined },
    hubspotFor: async () => ({ createNote }) as unknown as Awaited<ReturnType<WebhookDeps["hubspotFor"]>>,
    ...over,
  });
}

test("baja nueva: nota en el contacto y un solo aviso, aunque toque el botón dos veces", async () => {
  const notes: unknown[] = [];
  const w = optOutWebhook(async (n) => { notes.push(n); return "n1"; });
  await handleKapsoEvent(optOutEvent, w.deps);
  await handleKapsoEvent(optOutEvent, w.deps);
  assert.deepEqual(notes, [{ contactId: "c-9", body: OPT_OUT_NOTE }]);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0], /Ana de Clínica Demo.*pidió no recibir más mensajes.*Dejé la nota/);
});

test("baja nueva: si HubSpot falla, la baja queda y el aviso dice que no hay nota", async () => {
  const w = optOutWebhook(async () => { throw new HubSpotScopeError(["crm.objects.contacts.write"]); });
  assert.equal(await handleKapsoEvent(optOutEvent, w.deps), "opt_out");
  assert.deepEqual(w.optOuts, ["573000000006"]);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0], /No pude dejar la nota en HubSpot/);
  assert.ok(w.logs.some((l) => l.action === "wa_opt_out_note_failed"));
});

test("baja por la preferencia de marketing de WhatsApp: avisa solo si es nueva", async () => {
  for (const newOptOut of [true, false]) {
    const notes: unknown[] = [];
    const w = optOutWebhook(async (n) => { notes.push(n); return "n1"; }, {
      optOuts: { add: async () => false, applyMarketingPreference: async () => ({ applied: true, newOptOut }) },
    });
    const payload = { contact: { wa_id: "573000000006" }, marketing_preference: { status: newOptOut ? "stopped" : "resumed", sequence: 3 } };
    assert.equal(await handleKapsoEvent({ event: "whatsapp.contact.marketing_preference_changed", payload }, w.deps), "preference_applied");
    assert.equal(w.notices.length, newOptOut ? 1 : 0);
    assert.equal(notes.length, newOptOut ? 1 : 0);
  }
});

test("failed de una visita virtual: avisa a quien la pidió; estados viejos no retroceden", async () => {
  const stored: OutboundMessageRow & { id: string } = {
    id: "m1", tenant_id: TENANT, kind: "virtual_visit", phone: "+573000000007", recipient_name: "Luis Demo", piece_title: "Pieza Demo",
    mode: "live", wamid: "wamid.VV", status: "read", requested_by: "573000000099",
  };
  const updates: unknown[] = [];
  const notifiedTo: Array<string | null> = [];
  const w = fakeWebhook({
    messages: { findByWamid: async () => ({ ...stored }), findLatestByPhone: async () => null, update: async (_id, p) => { updates.push(p); } },
    notify: async (_t, phone) => { notifiedTo.push(phone); },
  });
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.delivered", payload: { message: { id: "wamid.VV" } } }, w.deps), "status_stale");
  const failed = { message: { id: "wamid.VV", kapso: { origin: "cloud_api", statuses: [{ status: "sent" }, { status: "failed", errors: [{ code: 131026, title: "Undeliverable" }] }] } } };
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.failed", payload: failed }, w.deps), "failure_handled");
  assert.deepEqual(notifiedTo, ["573000000099"]);
  assert.equal((updates[0] as { status: string }).status, "failed");
});

test("entregas: lote y suelta; phone_number_id para hallar el canal", () => {
  const batch = { type: "whatsapp.message.received", batch: true, data: [{ message: { id: "a" }, phone_number_id: "1" }, { message: { id: "b" }, phone_number_id: "1" }] };
  assert.deepEqual(parseKapsoDeliveries(batch, null).map((d) => d.event), ["whatsapp.message.received", "whatsapp.message.received"]);
  assert.equal(phoneNumberIdOf(batch), "1");
  assert.equal(parseKapsoDeliveries({ message: { id: "c" }, phone_number_id: "2" }, "whatsapp.message.read")[0].event, "whatsapp.message.read");
  assert.deepEqual(parseKapsoDeliveries({ entry: [] }, null), []);
});

test("firma del webhook: HMAC-SHA256 hex del cuerpo crudo con el secreto del canal", () => {
  const raw = JSON.stringify({ message: { id: "x" }, phone_number_id: "1" });
  const sig = crypto.createHmac("sha256", CHANNEL.webhook_secret!).update(raw).digest("hex");
  assert.equal(verifyHmacHexSignature(raw, sig, CHANNEL.webhook_secret), true);
  assert.equal(verifyHmacHexSignature(raw + " ", sig, CHANNEL.webhook_secret), false);
  assert.equal(verifyHmacHexSignature(raw, sig, null), false);
});

test("preferencia de marketing: eventos viejos se descartan; resumed no quita una baja por botón", () => {
  assert.deepEqual(decideMarketingPreference(null, "stopped", 5), { active: true, source: "marketing_preference", sequence: 5 });
  assert.equal(decideMarketingPreference(null, "resumed", 5), null);
  assert.equal(decideMarketingPreference({ source: "marketing_preference", active: false, sequence: 7 }, "stopped", 6), null);
  assert.deepEqual(decideMarketingPreference({ source: "marketing_preference", active: true, sequence: 7 }, "resumed", 8), { active: false, source: "marketing_preference", sequence: 8 });
  assert.equal(decideMarketingPreference({ source: "button", active: true, sequence: null }, "resumed", 9), null);
});

// ------------------------------------------------------------
// Flujo 2: visita virtual
// ------------------------------------------------------------

const PIECE: ContentPiece = {
  id: "p1", tenant_id: TENANT, slug: "pieza-demo", title: "Pieza Demo", product: "Producto Demo", especialidades: [],
  image_url: "https://example.test/pieza.png", template_name: "pieza_demo", template_lang: "es",
  template_params: ["first_name"], body_preview: "Hola {{first_name}}, …", active: true,
};

function fakeVv(over: Partial<VirtualVisitDeps> = {}) {
  const sent: string[] = [];
  const notes: unknown[] = [];
  const kv = memoryKv();
  const deps: VirtualVisitDeps = {
    now: () => NOW,
    mode: "live",
    allowlist: new Set(),
    kv,
    hubspot: {
      async getContacts(ids) {
        const all = [
          { id: "11", firstName: "Ana", lastName: "Demo", mobile: "+573000000011", company: "Clínica Ficticia" },
          { id: "12", firstName: "Luis", lastName: "Demo", phone: "+576010000012", company: "Clínica Ficticia" },
          { id: "13", firstName: "Eva", lastName: "Demo", mobile: "+573000000013", company: "Empresa Propia Demo" },
        ];
        return all.filter((c) => ids.includes(c.id));
      },
      async createNote(input) {
        notes.push(input);
        return "n1";
      },
    },
    pieces: { listActive: async () => [PIECE], getBySlug: async (_t, slug) => (slug === PIECE.slug ? PIECE : null) },
    optOuts: { isOptedOut: async () => false, add: async () => true },
    outbound: { insert: async () => undefined, lastVisitByPhone: async () => new Map() },
    send: async (req) => {
      sent.push(req.to);
      return { status: "sent", wamid: `wamid.VV${sent.length}`, mode: "live" };
    },
    log: async () => undefined,
    newId: () => "11111111-2222-3333-4444-555555555555",
    ...over,
  };
  return { deps, sent, notes, kv };
}

const ctx = (turnId: string, requester = "573000000099") => ({ tenantId: TENANT, requester, turnId, channel: CHANNEL });

test("prepare_virtual_visit: excluye sin celular y empresa excluida; guarda la vista previa", async () => {
  const v = fakeVv();
  const r = await prepareVirtualVisit(ctx("turno-1"), { contactIds: ["11", "12", "13"], pieceSlug: "pieza-demo" }, v.deps);
  assert.equal(r.status, "preview");
  assert.deepEqual((r.recipients as Array<{ phone: string }>).map((x) => x.phone), ["+573000000011"]);
  assert.equal((r.excluded as unknown[]).length, 2);
  assert.equal(r.text_example, "Hola Ana, …");
  assert.ok(v.kv.data.has(`wa:vv:${TENANT}:${r.preview_id}`));
  assert.equal(v.sent.length, 0, "preparar no envía");
});

test("prepare_virtual_visit: avisa quién ya recibió la pieza, sin excluirlo", async () => {
  const asked: unknown[] = [];
  const v = fakeVv({
    outbound: {
      insert: async () => undefined,
      lastVisitByPhone: async (...args) => {
        asked.push(args);
        // 02:00 UTC del 5 = 9 p. m. del 4 en Bogotá.
        return new Map([["+573000000011", "2026-12-05T02:00:00Z"]]);
      },
    },
  });
  const r = await prepareVirtualVisit(ctx("t"), { contactIds: ["11"], pieceSlug: "pieza-demo" }, v.deps);
  assert.deepEqual(r.recipients, [{ name: "Ana Demo", company: "Clínica Ficticia", phone: "+573000000011", already_sent_on: "4-dic" }]);
  const since = new Date(NOW.getTime() - 30 * 864e5).toISOString();
  assert.deepEqual(asked, [[TENANT, "pieza-demo", ["+573000000011"], since]]);
});

test("prepare_virtual_visit: si no puede revisar las visitas anteriores, sigue y lo dice", async () => {
  const v = fakeVv({ outbound: { insert: async () => undefined, lastVisitByPhone: async () => { throw new Error("caído"); } } });
  const r = await prepareVirtualVisit(ctx("t"), { contactIds: ["11"], pieceSlug: "pieza-demo" }, v.deps);
  assert.equal(r.status, "preview");
  assert.equal(r.repeat_check_failed, true);
});

test("prepare_virtual_visit: más de 10 contactos se rechaza", async () => {
  const v = fakeVv();
  const ids = Array.from({ length: 11 }, (_, i) => String(100 + i));
  const r = await prepareVirtualVisit(ctx("t"), { contactIds: ids, pieceSlug: "pieza-demo" }, v.deps);
  assert.equal(r.status, "error");
  assert.match(String(r.error), /máximo por confirmación es 10/);
});

test("send_virtual_visit sin un id válido: rechazado y no envía nada", async () => {
  const v = fakeVv();
  for (const previewId of ["", "1", "no-existe-aaaa-bbbb"]) {
    const r = await sendVirtualVisit(ctx("turno-2"), { previewId }, v.deps);
    assert.equal(r.status, "rejected", previewId);
  }
  assert.equal(v.sent.length, 0);
});

test("send_virtual_visit: exige un turno nuevo, la misma conversación y se usa una sola vez", async () => {
  const v = fakeVv();
  const prep = await prepareVirtualVisit(ctx("turno-1"), { contactIds: ["11"], pieceSlug: "pieza-demo" }, v.deps);
  const id = String(prep.preview_id);

  const sameTurn = await sendVirtualVisit(ctx("turno-1"), { previewId: id }, v.deps);
  assert.equal(sameTurn.status, "rejected");
  const otherUser = await sendVirtualVisit(ctx("turno-2", "573000000098"), { previewId: id }, v.deps);
  assert.equal(otherUser.status, "rejected");
  assert.equal(v.sent.length, 0);

  const ok = await sendVirtualVisit(ctx("turno-2"), { previewId: id }, v.deps);
  assert.equal(ok.status, "done");
  assert.deepEqual(v.sent, ["+573000000011"]);
  assert.match((v.notes[0] as { body: string }).body, /^Visita virtual por WhatsApp: Pieza Demo · enviada desde el número de Comercial Demo$/);

  const again = await sendVirtualVisit(ctx("turno-3"), { previewId: id }, v.deps);
  assert.equal(again.status, "rejected");
  assert.equal(v.sent.length, 1);
});

test("visita virtual sin Upstash: no se ofrece ningún envío (fail-closed)", async () => {
  const v = fakeVv({ kv: null });
  assert.equal((await prepareVirtualVisit(ctx("t"), { contactIds: ["11"], pieceSlug: "pieza-demo" }, v.deps)).status, "error");
});

test("panel: la API key y el secreto del canal salen enmascarados y el PUT los conserva si llegan vacíos o enmascarados", async () => {
  const { CHANNEL_TOKEN_FIELDS, dropUnchangedFields, maskFields } = await import("../lib/tenant-secrets");
  const masked = maskFields(CHANNEL, CHANNEL_TOKEN_FIELDS);
  assert.ok(!JSON.stringify(masked).includes(CHANNEL.api_key!));
  assert.equal(masked.phone_number_id, CHANNEL.phone_number_id);
  const kept = dropUnchangedFields({ api_key: masked.api_key, webhook_secret: "", sender_label: "Otro" }, CHANNEL, CHANNEL_TOKEN_FIELDS);
  assert.deepEqual(kept, { sender_label: "Otro" });
  const changed = dropUnchangedFields({ api_key: "key_nueva_000000000000000" }, CHANNEL, CHANNEL_TOKEN_FIELDS);
  assert.deepEqual(changed, { api_key: "key_nueva_000000000000000" });
});

test("recordatorio de HubSpot: se quita solo si el WhatsApp lo envía el agente", async () => {
  const optOuts = { isOptedOut: async (_t: string, phone: string) => phone === "+573000000009" };
  const live = { mode: "live" as const, allowlist: new Set<string>(), optOuts };
  const phone = "+573000000001";
  assert.equal(await isAutomaticFollowup(CHANNEL, phone, live), true);
  // Casos en que alguien tiene que hacerlo a mano: el recordatorio se queda.
  assert.equal(await isAutomaticFollowup(CHANNEL, null, live), false, "sin celular");
  assert.equal(await isAutomaticFollowup(CHANNEL, "+573000000009", live), false, "dado de baja");
  assert.equal(await isAutomaticFollowup(null, phone, live), false, "sin canal");
  assert.equal(await isAutomaticFollowup({ ...CHANNEL, followups_enabled: false }, phone, live), false, "seguimientos apagados");
  assert.equal(await isAutomaticFollowup(CHANNEL, phone, { ...live, mode: "off" }), false);
  assert.equal(await isAutomaticFollowup(CHANNEL, phone, { ...live, mode: "dry_run" }), false);
  assert.equal(await isAutomaticFollowup(CHANNEL, phone, { ...live, allowlist: new Set(["573000000002"]) }), false, "fuera de la lista");
  const failing = { isOptedOut: async () => { throw new Error("db caída"); } };
  assert.equal(await isAutomaticFollowup(CHANNEL, phone, { ...live, optOuts: failing }), false, "ante la duda, recordatorio");
});

test("createTaskDetailed: skipReminder omite hs_task_reminders y conserva fecha y dueño", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const adapter = new HubSpotAdapter("token_demo", null, "77");
  (adapter as unknown as { client: unknown }).client = {
    post: async (_url: string, body: { properties: Record<string, unknown> }) => {
      posted.push(body.properties);
      return { data: { id: "9001" } };
    },
  };
  const input = { contactId: "501", title: "Seguimiento", dueDate: "2026-12-07", dueTime: "09:00" };
  const due = new Date("2026-12-07T09:00:00-05:00").getTime();
  assert.equal((await adapter.createTaskDetailed({ ...input, skipReminder: true })).id, "9001");
  await adapter.createTaskDetailed(input);
  assert.equal("hs_task_reminders" in posted[0], false);
  assert.equal(posted[0].hs_timestamp, due);
  assert.equal(posted[0].hubspot_owner_id, "77");
  assert.equal(posted[1].hs_task_reminders, String(due));
});

test("failed de una visita virtual: nota en el contacto y consejo de 24 h solo con el límite de Meta", async () => {
  const run = async (code: number, createNote: (n: unknown) => Promise<string>) => {
    let status: OutboundMessageRow["status"] = "accepted";
    let notifiedAt: string | null = null;
    const w = fakeWebhook({
      messages: {
        findByWamid: async () => ({
          id: "m3", tenant_id: TENANT, kind: "virtual_visit", contact_id: "c-7", phone: "+573000000007", recipient_name: "Luis Demo",
          piece_title: "Pieza Demo", mode: "live", wamid: "wamid.V3", status, requested_by: "573000000099", failure_notified_at: notifiedAt,
        }),
        findLatestByPhone: async () => null,
        update: async (_id, p) => { status = p.status ?? status; notifiedAt = p.failure_notified_at ?? notifiedAt; },
      },
      hubspotFor: async () => ({ createNote }) as unknown as Awaited<ReturnType<WebhookDeps["hubspotFor"]>>,
    });
    const payload = { message: { id: "wamid.V3", kapso: { origin: "cloud_api", statuses: [{ status: "failed", errors: [{ code }] }] } } };
    assert.equal(await handleKapsoEvent({ event: "whatsapp.message.failed", payload }, w.deps), "failure_handled");
    assert.equal(await handleKapsoEvent({ event: "whatsapp.message.failed", payload }, w.deps), "failure_duplicate");
    assert.equal(w.notices.length, 1);
    return w;
  };
  const notes: Array<{ contactId: string; body: string }> = [];
  const save = async (n: unknown) => { notes.push(n as { contactId: string; body: string }); return "n1"; };

  const limited = await run(131049, save);
  assert.equal(notes.length, 1, "una sola nota aunque el evento se repita");
  assert.equal(notes[0].contactId, "c-7");
  assert.match(notes[0].body, /Pieza Demo.*no se entregó: Meta limitó/);
  assert.match(limited.notices[0], /Espera al menos 24 horas.*Dejé la nota/);

  const noWhatsApp = await run(131026, save);
  assert.ok(!noWhatsApp.notices[0].includes("24 horas"));

  const broken = await run(131049, async () => { throw new HubSpotScopeError(["crm.objects.contacts.write"]); });
  assert.match(broken.notices[0], /No pude dejar la nota en HubSpot/);
  assert.ok(broken.logs.some((l) => l.action === "wa_vv_failure_note_failed"));
});
