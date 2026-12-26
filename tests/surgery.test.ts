import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalizeFirst, cleanSurgeryInput, dropSingleQuantity, firstSurname, listSurgeries, prepareSurgery, recordSurgery, sendSurgery, type SurgeryDeps } from "../lib/outbound/surgery";
import { handleKapsoEvent, type WebhookDeps } from "../lib/outbound/webhook-events";
import { OutboundSendError, type SendRequest } from "../lib/outbound/sender";
import { memoryKv } from "../lib/outbound/kv";
import { normalizeChannel } from "../lib/outbound/store";
import { parseSurgeryPayload, surgeryPayload, type OutboundMessageRow, type SurgeryRow } from "../lib/outbound/types";
import { outboundChannelSchema } from "../lib/schemas";
import { toAgentInput, ONLY_PDF_REPLY } from "../lib/inbound";
import { memorySurgeries } from "./helpers/surgeries";

// Todo es ficticio: médicos, pacientes, números e ids.

const TENANT = "tenant-demo";
const NOW = new Date("2026-12-07T15:05:00Z");
const ID = "11111111-2222-3333-4444-555555555555";
const DOCTOR = "573000000021";
const ASKER = "573000000099";
const CHANNEL = normalizeChannel({
  tenant_id: TENANT,
  sender_label: "Comercial Demo",
  surgeries_enabled: true,
  surgery_template_name: "cirugia_demo",
  recipient_exclusions: { companies: ["Empresa Propia Demo"] },
});
const ORDER = { contactId: "21", treatment: "Dr.", patient: "PACIENTE FICTICIA DEMO", material: "chips óseos 15 cc" };
const ctx = (turnId: string, requester = ASKER) => ({ tenantId: TENANT, requester, turnId, channel: CHANNEL });

const CONTACTS: Record<string, { id: string; firstName?: string; lastName?: string; mobile?: string; phone?: string; company?: string }> = {
  "21": { id: "21", firstName: "Luis", lastName: "Médico Demo", mobile: `+${DOCTOR}`, company: "Clínica Ficticia" },
  "22": { id: "22", firstName: "Ana", lastName: "Sin Celular", phone: "+576010000012" },
  "23": { id: "23", firstName: "Eva", lastName: "Interna", mobile: "+573000000023", company: "Empresa Propia Demo" },
};

function world(over: Partial<SurgeryDeps> = {}, rows: SurgeryRow[] = []) {
  const { db, repo } = memorySurgeries(rows);
  const sent: SendRequest[] = [];
  const notes: Array<{ contactId?: string | null; body: string }> = [];
  const messages: OutboundMessageRow[] = [];
  const deps: SurgeryDeps = {
    now: () => NOW,
    mode: "live",
    allowlist: new Set(),
    kv: memoryKv(),
    hubspot: {
      getContact: async (id) => CONTACTS[id] ?? null,
      createNote: async (n) => { notes.push(n); return "n1"; },
    },
    surgeries: repo,
    optOuts: { isOptedOut: async () => false, add: async () => true },
    outbound: { insert: async (m) => { messages.push(m); } },
    send: async (req) => { sent.push(req); return { status: "sent", wamid: "wamid.SX1", mode: "live" }; },
    log: async () => undefined,
    newId: () => ID,
    ...over,
  };
  return { deps, db, repo, sent, notes, messages };
}

function webhook(w: ReturnType<typeof world>, over: Partial<WebhookDeps> = {}) {
  const notices: Array<{ to: string | null; text: string }> = [];
  const logs: unknown[] = [];
  const deps: WebhookDeps = {
    tenantId: TENANT,
    messages: {
      findByWamid: async (id) => { const m = w.messages.find((x) => x.wamid === id); return m ? { ...m, id: "m1" } : null; },
      findLatestByPhone: async () => null,
      update: async () => undefined,
    },
    followups: { findByWamid: async () => null, update: async () => undefined },
    surgeries: w.repo,
    hubspotFor: async () => w.deps.hubspot as unknown as Awaited<ReturnType<WebhookDeps["hubspotFor"]>>,
    optOuts: { add: async () => true, applyMarketingPreference: async () => ({ applied: true, newOptOut: false }) },
    notify: async (_t, to, text) => { notices.push({ to, text }); },
    log: async (_t, action, details) => { logs.push({ action, details }); },
    now: () => NOW,
    sleep: async () => undefined,
    ...over,
  };
  const receive = (message: Record<string, unknown>) =>
    handleKapsoEvent({ event: "whatsapp.message.received", payload: { message: { id: "wamid.R1", from: DOCTOR, kapso: { direction: "inbound" }, ...message } } }, deps);
  const tap = (payload: string, extra = {}) => receive({ type: "button", timestamp: "1796673540", button: { payload, text: "…" }, ...extra });
  return { deps, notices, logs, receive, tap };
}

async function sentSurgery(over: Partial<SurgeryDeps> = {}) {
  const w = world(over);
  await prepareSurgery(ctx("t1"), ORDER, w.deps);
  const r = await sendSurgery(ctx("t2"), { previewId: ID }, w.deps);
  assert.equal(r.status, "sent");
  return w;
}

test("cirugía: los datos del paciente se reducen al nombre; documento o teléfono se rechazan", () => {
  const ok = cleanSurgeryInput({ ...ORDER, institution: "Clínica\n Ficticia", surgeryDate: "2026-12-26" });
  assert.deepEqual(ok, {
    ok: true,
    data: { treatment: "Dr.", patient: "Paciente Ficticia Demo", material: "Chips óseos 15 cc", institution: "Clínica Ficticia", surgeryDate: "2026-12-26" },
  });
  for (const bad of [
    { patient: "Paciente Demo 10000001" },
    { patient: "" },
    { material: "chips 15 cc CC 10.000.001" },
    { institution: "Clínica Ficticia 300 000 0021" },
    { surgeryDate: "26/12/2026" },
    { surgeryDate: "2026-02-31" },
    { treatment: "Doctor" },
  ]) {
    assert.equal(cleanSurgeryInput({ ...ORDER, ...bad }).ok, false, JSON.stringify(bad));
  }
});

test("cirugía: preparar no envía; enviar exige un turno nuevo y la misma conversación, una sola vez", async () => {
  const w = world();
  const p = await prepareSurgery(ctx("t1"), ORDER, w.deps);
  assert.equal(p.status, "preview");
  assert.equal(p.doctor, "Dr. Luis Médico Demo");
  assert.equal(p.phone_ending, "0021");
  assert.equal((await sendSurgery(ctx("t1"), { previewId: ID }, w.deps)).status, "rejected");
  assert.equal((await sendSurgery(ctx("t2", "573000000098"), { previewId: ID }, w.deps)).status, "rejected");
  assert.equal(w.sent.length, 0);
  assert.equal(w.db.size, 0);

  assert.equal((await sendSurgery(ctx("t2"), { previewId: ID }, w.deps)).status, "sent");
  assert.equal((await sendSurgery(ctx("t3"), { previewId: ID }, w.deps)).status, "rejected");
  assert.equal(w.sent.length, 1);
  const { to, template } = w.sent[0];
  assert.equal(to, `+${DOCTOR}`);
  assert.deepEqual(template.body.map((b) => b.text), ["Dr. Médico", "Paciente Ficticia Demo", "Chips óseos 15 cc"]);
  assert.deepEqual(template.quickReplyPayloads, [
    { index: 0, payload: surgeryPayload("confirm", ID) },
    { index: 1, payload: surgeryPayload("question", ID) },
  ]);
  assert.equal(template.headerImageUrl, undefined);
  assert.equal(w.db.get(ID)!.status, "sent");
  assert.equal(w.messages[0].kind, "surgery");
  assert.equal(w.notes.length, 0, "la nota se crea con la respuesta, no con el envío");
});

test("cirugía: no se prepara sin celular, con baja, empresa excluida o contacto inexistente", async () => {
  const w = world();
  assert.equal((await prepareSurgery(ctx("t"), { ...ORDER, contactId: "22" }, w.deps)).status, "cannot_send");
  assert.equal((await prepareSurgery(ctx("t"), { ...ORDER, contactId: "23" }, w.deps)).status, "cannot_send");
  assert.equal((await prepareSurgery(ctx("t"), { ...ORDER, contactId: "99" }, w.deps)).status, "error");
  const out = world({ optOuts: { isOptedOut: async () => true, add: async () => true } });
  assert.equal((await prepareSurgery(ctx("t"), ORDER, out.deps)).status, "cannot_send");
  assert.equal((await prepareSurgery(ctx("t"), ORDER, world({ kv: null }).deps)).status, "error");
});

test("cirugía: si la plantilla lleva la institución y la orden no la trae, se pide", async () => {
  const channel = { ...CHANNEL, surgery_template_params: ["doctor", "patient", "material", "institution"] };
  const r = await prepareSurgery({ ...ctx("t"), channel }, ORDER, world().deps);
  assert.equal(r.status, "invalid");
  assert.match(String(r.errors), /institution/);
});

test("cirugía: avisa si ya se le escribió por el mismo paciente", async () => {
  const w = await sentSurgery();
  const again = await prepareSurgery(ctx("t5"), { ...ORDER, patient: "Paciente Ficticia DEMO" }, w.deps);
  assert.deepEqual(again.already_sent, { on: "7-dic", status: "sent" });
  const other = await prepareSurgery(ctx("t5"), { ...ORDER, patient: "Otra Persona" }, w.deps);
  assert.equal(other.already_sent, undefined);
});

test("cirugía: sin registro no se envía; dry_run no registra; un rechazo queda failed", async () => {
  const broken = world();
  broken.repo.insert = async () => { throw new Error("caído"); };
  await prepareSurgery(ctx("t1"), ORDER, broken.deps);
  assert.equal((await sendSurgery(ctx("t2"), { previewId: ID }, broken.deps)).status, "rejected");
  assert.equal(broken.sent.length, 0);

  const dry = world({ mode: "dry_run", send: async () => ({ status: "dry_run" }) });
  await prepareSurgery(ctx("t1"), ORDER, dry.deps);
  assert.equal((await sendSurgery(ctx("t2"), { previewId: ID }, dry.deps)).status, "dry_run");
  assert.equal(dry.db.size + dry.messages.length + dry.notes.length, 0);

  const ko = world({ send: async () => { throw new OutboundSendError({ code: 132001 }); } });
  await prepareSurgery(ctx("t1"), ORDER, ko.deps);
  const r = await sendSurgery(ctx("t2"), { previewId: ID }, ko.deps);
  assert.equal(r.status, "not_sent");
  assert.match(String(r.reason), /no existe o no está aprobada/);
  assert.equal(ko.db.get(ID)!.status, "failed");
});

test("botón «confirmo»: guarda la evidencia con la hora del médico, nota y un solo aviso", async () => {
  const w = await sentSurgery();
  const h = webhook(w);
  assert.equal(await h.tap(surgeryPayload("confirm", ID)), "surgery_confirmed");
  assert.equal(await h.tap(surgeryPayload("confirm", ID), { id: "wamid.R2" }), "surgery_duplicate");
  const row = w.db.get(ID)!;
  assert.equal(row.status, "confirmed");
  assert.equal(row.response_source, "button");
  assert.equal(row.response_wamid, "wamid.R1");
  assert.equal(row.responded_at, new Date(1796673540 * 1000).toISOString());
  assert.equal(w.notes.length, 1);
  assert.equal(w.notes[0].contactId, "21");
  assert.match(w.notes[0].body, /Dr\. Luis Médico Demo aceptó el material · Paciente: Paciente Ficticia Demo · Material: Chips óseos 15 cc · Respuesta: tocó el botón/);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].to, ASKER);
  assert.match(h.notices[0].text, /confirmó la cirugía/);
});

test("botón: desde otro número, de otro tenant o con un id desconocido no confirma nada", async () => {
  const w = await sentSurgery();
  const h = webhook(w);
  assert.equal(await h.tap(surgeryPayload("confirm", ID), { from: "573000000077" }), "surgery_unknown");
  assert.equal(await h.tap(surgeryPayload("confirm", ID.replace("1", "9"))), "surgery_unknown");
  assert.equal(await webhook(w, { tenantId: "otro" }).tap(surgeryPayload("confirm", ID)), "surgery_unknown");
  assert.equal(w.db.get(ID)!.status, "sent");
  assert.equal(h.notices.length, 0);
  assert.equal(parseSurgeryPayload("ZAGENT_SX_OK:1"), null);
  assert.equal(parseSurgeryPayload("ZAGENT_OPT_OUT"), null);
});

test("botón «tengo una pregunta»: avisa; después puede confirmar, y una pregunta tardía no borra el sí", async () => {
  const w = await sentSurgery();
  const h = webhook(w);
  assert.equal(await h.tap(surgeryPayload("question", ID)), "surgery_question");
  assert.equal(w.notes.length, 0);
  assert.match(h.notices[0].text, /tiene una pregunta/);
  assert.equal(await h.tap(surgeryPayload("confirm", ID)), "surgery_confirmed");
  assert.equal(await h.tap(surgeryPayload("question", ID)), "surgery_duplicate");
  assert.equal(w.db.get(ID)!.status, "confirmed");
});

test("el médico escribe en el chat: un solo aviso, sin guardar ni reenviar el texto", async () => {
  const w = await sentSurgery();
  const h = webhook(w);
  const text = { type: "text", text: { body: "Excelente, texto privado" } };
  assert.equal(await h.receive(text), "surgery_chat_reply");
  assert.equal(await h.receive(text), "inbound_ignored");
  assert.equal(await h.receive({ ...text, from: "573000000077" }), "inbound_ignored");
  assert.equal(h.notices.length, 1);
  assert.ok(!JSON.stringify([h.notices, h.logs, [...w.db.values()]]).includes("texto privado"));
  assert.equal(w.db.get(ID)!.status, "replied", "escribir no cuenta como aceptar");
});

test("registro manual: solo una cirugía existente; la nota dice que fue manual", async () => {
  const w = await sentSurgery();
  assert.equal((await recordSurgery(ctx("t3"), { surgeryId: "1" }, w.deps)).status, "error");
  assert.equal((await recordSurgery(ctx("t3"), { surgeryId: ID }, w.deps)).status, "confirmed");
  assert.equal((await recordSurgery(ctx("t4"), { surgeryId: ID }, w.deps)).status, "already_confirmed");
  assert.equal(w.db.get(ID)!.confirmed_by, ASKER);
  assert.equal(w.notes.length, 1);
  assert.match(w.notes[0].body, /registro manual/);
  const [listed] = await listSurgeries(TENANT, w.deps);
  assert.equal(listed.status, "confirmed");
  assert.equal(listed.confirmed_via, "manual");
});

test("confirmación con HubSpot caído: la evidencia queda y el aviso dice que no hay nota", async () => {
  const w = await sentSurgery();
  const h = webhook(w, { hubspotFor: async () => null });
  assert.equal(await h.tap(surgeryPayload("confirm", ID)), "surgery_confirmed");
  assert.equal(w.db.get(ID)!.status, "confirmed");
  assert.ok(w.db.get(ID)!.hubspot_error);
  assert.match(h.notices[0].text, /no pude dejar la nota en HubSpot/);
});

test("mensaje no entregado: la cirugía queda failed y el aviso no habla de visita virtual", async () => {
  const w = await sentSurgery();
  const h = webhook(w);
  const message = { id: "wamid.SX1", kapso: { statuses: [{ status: "failed", errors: [{ code: 131026 }] }] } };
  assert.equal(await handleKapsoEvent({ event: "whatsapp.message.failed", payload: { message } }, h.deps), "failure_handled");
  assert.equal(w.db.get(ID)!.status, "failed");
  assert.match(h.notices[0].text, /cirugía de Paciente Ficticia Demo.*no se entregó/);
  assert.ok(!/visita virtual/.test(h.notices[0].text));
  assert.equal(w.notes.length, 0);
});

test("panel: valida la plantilla de cirugías; una fila sin las columnas nuevas queda apagada", () => {
  assert.ok(outboundChannelSchema.safeParse({ surgery_template_params: ["doctor", { name: "paciente", value: "patient" }], surgery_image_url: null }).success);
  assert.ok(!outboundChannelSchema.safeParse({ surgery_template_params: ["first_name"] }).success);
  assert.ok(!outboundChannelSchema.safeParse({ surgery_image_url: "http://example.test/a.png" }).success);
  assert.equal(normalizeChannel({ tenant_id: TENANT }).surgeries_enabled, false);
});

test("entrada: un archivo que no es PDF se rechaza sin descargarlo", async () => {
  const creds = { provider: "kapso" as const, phoneId: "1", token: "x" };
  const r = await toAgentInput({ from: ASKER, type: "document", document: { id: "1", filename: "a.xlsx", mime_type: "application/vnd.ms-excel" } }, creds);
  assert.deepEqual(r, { ok: false, reply: ONLY_PDF_REPLY });
});

test("material: una sola unidad va sin número; volúmenes y cantidades mayores se conservan", () => {
  const cases: Array<[string, string]> = [
    ["sustituto óseo (cantidad 1)", "sustituto óseo"],
    ["sustituto óseo, cantidad: 1", "sustituto óseo"],
    ["Sustituto óseo x 1", "Sustituto óseo"],
    ["sustituto óseo (1 unidad)", "sustituto óseo"],
    ["1 sustituto óseo", "sustituto óseo"],
    ["un parche de duramadre", "parche de duramadre"],
    ["1 unidad de sustituto óseo", "sustituto óseo"],
    ["chips óseos 15 cc", "chips óseos 15 cc"],
    ["1 cc de DBM putty", "1 cc de DBM putty"],
    ["2 sustitutos óseos", "2 sustitutos óseos"],
    ["sustituto óseo (cantidad 2)", "sustituto óseo (cantidad 2)"],
    ["chips óseos 10 cc x 1", "chips óseos 10 cc"],
  ];
  for (const [input, expected] of cases) assert.equal(dropSingleQuantity(input), expected, input);
  const r = cleanSurgeryInput({ treatment: "Dr.", patient: "Ana Ejemplo", material: "sustituto óseo (cantidad 1)" });
  assert.ok(r.ok && r.data.material === "Sustituto óseo");
});

test("material: empieza con mayúscula y el resto queda como viene", () => {
  const cases: Array<[string, string]> = [
    ["matriz ósea desmineralizada 10 cc", "Matriz ósea desmineralizada 10 cc"],
    ["órtesis de prueba", "Órtesis de prueba"],
    ["DBM putty 5 cc", "DBM putty 5 cc"],
    ["Chips óseos 15 cc", "Chips óseos 15 cc"],
    ["15 cc de chips óseos", "15 cc de chips óseos"],
  ];
  for (const [input, expected] of cases) assert.equal(capitalizeFirst(input), expected, input);
  const r = cleanSurgeryInput({ treatment: "Dr.", patient: "Ana Ejemplo", material: "1 unidad de sustituto óseo" });
  assert.ok(r.ok && r.data.material === "Sustituto óseo");
});

test("saludo: primer apellido, con sus partículas", () => {
  const cases: Array<[string | null, string]> = [
    ["Miranda Grau", "Miranda"],
    ["Pérez-Gómez Ruiz", "Pérez-Gómez"],
    ["De la Hoz Pérez", "De la Hoz"],
    ["del Castillo Rojas", "del Castillo"],
    ["San Martín López", "San Martín"],
    ["Quintero", "Quintero"],
    ["  Prueba   Salas ", "Prueba"],
    [null, ""],
  ];
  for (const [input, expected] of cases) assert.equal(firstSurname(input), expected, String(input));
});
