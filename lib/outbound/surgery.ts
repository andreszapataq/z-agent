import { cleanPersonName, normalizeForMatch } from "../crm/contact-rules";
import { digitsOnly } from "../authorized";
import { hasLongNumber } from "../patient-data";
import { safeError } from "../safe-error";
import { shortSpanishDate } from "../unsent-proposals";
import type { KvStore } from "./kv";
import { isAllowedRecipient, type OutboundMode } from "./mode";
import { buildTemplateParams, exclusionReason, isOptOutError, pickWhatsAppMobile, type TemplateVars } from "./recipients";
import { OutboundSendError, type SendOutcome, type SendRequest } from "./sender";
import type { OptOutRepo, OutboundRepo } from "./followups";
import type { HubSpotOutboundClient } from "./hubspot-client";
import { SURGERY_BUTTONS, surgeryPayload, type OutboundChannel, type SurgeryRow } from "./types";

// ============================================================
// Flujo 3: confirmación de cirugías con el médico
// ============================================================
// Al comercial le llega la orden de una cirugía (texto, foto o PDF) y se la
// reenvía al agente. El agente saca los datos y, con el "sí" del comercial, le
// escribe al médico desde el número del comercial para que acepte el material.
// La aceptación es la evidencia: queda en wa_surgery_confirmations y como nota
// en el contacto del médico.
//
//   prepare_surgery_confirmation  valida y guarda la vista previa (Redis, 30 min)
//   send_surgery_confirmation     la consume una vez y envía; exige un mensaje
//                                 nuevo del comercial entre medias
//   botón «Sí, confirmo»          llega por el webhook con el id de la cirugía
//   record_surgery_confirmation   el médico aceptó escribiendo en el chat
//
// Datos del paciente: solo el nombre. La orden trae además documento, teléfono
// y diagnóstico; ninguno sale hacia WhatsApp ni se guarda en la tabla o la nota.

export const SURGERY_PREVIEW_TTL_SECONDS = 30 * 60;
// Ventana para avisar que ya se le escribió al médico por el mismo paciente.
export const SURGERY_REPEAT_DAYS = 30;
// Un mensaje del médico cuenta como posible respuesta solo durante este tiempo.
export const SURGERY_REPLY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SurgeryRepo = {
  insert(row: SurgeryRow): Promise<void>;
  get(tenantId: string, id: string): Promise<SurgeryRow | null>;
  listSince(tenantId: string, sinceIso: string): Promise<SurgeryRow[]>;
  // sending → sent (o → failed). Si el médico ya respondió, conserva su estado.
  markSent(id: string, wamid: string): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  // Pasa a confirmed solo si no lo estaba. true si lo cambió esta llamada.
  confirm(id: string, patch: Partial<SurgeryRow>): Promise<boolean>;
  // sending/sent/replied → question. true si cambió.
  markQuestion(id: string): Promise<boolean>;
  // sending/sent → replied, todas las de ese número desde sinceIso. Devuelve las que cambió.
  markReplied(tenantId: string, phone: string, sinceIso: string): Promise<SurgeryRow[]>;
  findByWamid(wamid: string): Promise<SurgeryRow | null>;
  setHubspotError(id: string, error: string): Promise<void>;
};

export type SurgeryDeps = {
  now(): Date;
  mode: OutboundMode;
  allowlist: Set<string>;
  kv: KvStore | null;
  hubspot: Pick<HubSpotOutboundClient, "getContact" | "createNote">;
  surgeries: SurgeryRepo;
  optOuts: Pick<OptOutRepo, "isOptedOut" | "add">;
  outbound: OutboundRepo;
  send(req: SendRequest): Promise<SendOutcome>;
  log(action: string, details: Record<string, unknown>): Promise<void>;
  newId(): string;
};

export type SurgeryContext = { tenantId: string; requester: string; turnId: string; channel: OutboundChannel };

export type SurgeryInput = {
  contactId?: string;
  treatment?: string;
  patient?: string;
  material?: string;
  institution?: string;
  surgeryDate?: string;
};

export function surgeriesReady(channel: OutboundChannel | null | undefined): boolean {
  return Boolean(channel?.surgeries_enabled && channel.surgery_template_name);
}

// ------------------------------------------------------------
// Datos de la orden
// ------------------------------------------------------------

type CleanSurgery = { treatment: string; patient: string; material: string; institution: string | null; surgeryDate: string | null };

// Meta rechaza variables con saltos de línea, tabuladores o espacios seguidos.
function oneLine(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

// Una sola unidad no se escribe: "sustituto óseo (cantidad 1)" → "sustituto
// óseo". Los volúmenes ("15 cc", "1 cc") se conservan.
const UNITS = "(?:cc|ml|mm|cm|g|gr|mg)\\b";
const ONE_TRAILING = /\s*[(,\-–]?\s*(?:cantidad|cant\.?|x|por)\s*:?\s*(?:1|una?|uno)\s*(?:unidad(?:es)?)?\s*\)?\s*$/i;
const ONE_LEADING = new RegExp(`^(?:1|una?|uno)\\s+(?:unidad(?:es)?\\s+(?:de\\s+)?)?(?!${UNITS})(?=\\p{L})`, "iu");
const ONE_UNIT_TRAILING = /\s*[(,]?\s*1\s*(?:unidad(?:es)?|und\.?|u\.?)\s*\)?\s*$/i;

export function dropSingleQuantity(material: string): string {
  const out = material.replace(ONE_TRAILING, "").replace(ONE_UNIT_TRAILING, "").replace(ONE_LEADING, "").trim();
  return out || material;
}

// El material va en su propia línea de la plantilla ("Material: Chips óseos
// 15 cc"), así que empieza con mayúscula. El resto se deja como viene (DBM, cc).
export function capitalizeFirst(text: string): string {
  return text.replace(/^\p{Ll}/u, (c) => c.toLocaleUpperCase("es"));
}

// En Colombia se saluda al médico por el primer apellido: "Dr. Miranda", no
// "Dr. Miranda Grau". Las partículas van con él: "De la Hoz Pérez" → "De la Hoz".
const SURNAME_PARTICLES = new Set(["de", "del", "la", "las", "los", "san", "santa", "van", "von", "da", "di", "do", "dos"]);

export function firstSurname(lastName: string | null | undefined): string {
  const words = oneLine(lastName).split(" ").filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    out.push(w);
    if (!SURNAME_PARTICLES.has(w.toLowerCase())) break;
  }
  return out.join(" ");
}

export function cleanSurgeryInput(input: SurgeryInput): { ok: true; data: CleanSurgery } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const treatment = oneLine(input.treatment);
  const patient = cleanPersonName(oneLine(input.patient)) || "";
  const material = capitalizeFirst(dropSingleQuantity(oneLine(input.material)));
  const institution = oneLine(input.institution);
  const surgeryDate = oneLine(input.surgeryDate);

  if (treatment !== "Dr." && treatment !== "Dra.") errors.push("treatment: usa 'Dr.' o 'Dra.'");
  if (!patient) errors.push("patient: falta el nombre del paciente");
  else if (/\d/.test(patient)) errors.push("patient: solo el nombre, sin documento, teléfono ni edad");
  else if (patient.length > 100) errors.push("patient: demasiado largo, solo el nombre");
  if (!material) errors.push("material: falta el material solicitado");
  else if (material.length > 80) errors.push("material: máximo 80 caracteres, solo el producto y la cantidad");
  for (const [field, value] of [["material", material], ["institution", institution]] as const) {
    if (hasLongNumber(value)) errors.push(`${field}: no incluyas números de documento ni teléfonos`);
  }
  if (institution.length > 100) errors.push("institution: solo el nombre de la institución");
  if (surgeryDate && !isRealDate(surgeryDate)) errors.push("surgery_date: usa YYYY-MM-DD, u omítela si la orden no la trae");

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: { treatment, patient, material, institution: institution || null, surgeryDate: surgeryDate || null } };
}

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// "2026-12-26" → "26-dic-2026"
function longDate(date: string): string {
  return `${shortSpanishDate(date)}-${date.slice(0, 4)}`;
}

function bogotaDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

function bogotaDateTime(iso: string): string {
  const time = new Date(iso).toLocaleTimeString("es-CO", { timeZone: "America/Bogota", hour: "numeric", minute: "2-digit", hour12: true });
  return `${longDate(bogotaDay(iso))}, ${oneLine(time)}`;
}

// ------------------------------------------------------------
// Preparar y enviar
// ------------------------------------------------------------

type StoredSurgery = CleanSurgery & {
  id: string;
  tenantId: string;
  requester: string;
  turnId: string;
  contactId: string;
  doctorName: string;
  // Como va en el saludo: "Dr. Gutiérrez" (primer apellido).
  doctorGreeting: string;
  phone: string;
};

const key = (tenantId: string, id: string) => `wa:sx:${tenantId}:${id}`;
const NO_KV = "La confirmación de cirugías no está disponible: falta el almacén temporal (Upstash).";

function templateVars(s: StoredSurgery, channel: OutboundChannel): TemplateVars {
  return {
    doctor: s.doctorGreeting,
    patient: s.patient,
    material: s.material,
    institution: s.institution,
    surgery_date: s.surgeryDate ? longDate(s.surgeryDate) : null,
    sender_label: channel.sender_label,
  };
}

export async function prepareSurgery(ctx: SurgeryContext, input: SurgeryInput, deps: SurgeryDeps): Promise<Record<string, unknown>> {
  if (!deps.kv) return { status: "error", error: NO_KV };
  const contactId = oneLine(input.contactId);
  if (!contactId) return { status: "error", error: "Falta contact_id: busca al médico con search_contact." };
  const clean = cleanSurgeryInput(input);
  if (!clean.ok) return { status: "invalid", errors: clean.errors };

  const c = await deps.hubspot.getContact(contactId);
  if (!c) return { status: "error", error: "Ese contacto no existe en el CRM. Busca al médico con search_contact." };
  const fullName = [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
  const cannot = (reason: string) => ({ status: "cannot_send", doctor: fullName || null, reason });
  if (!fullName) return cannot("el contacto no tiene nombre en el CRM");
  const exclusion = exclusionReason({ company: c.company, jobtitle: c.jobtitle, especialidad: c.especialidad }, ctx.channel.recipient_exclusions);
  if (exclusion) return cannot(exclusion);
  const phone = pickWhatsAppMobile(c.mobile, c.phone);
  if (!phone) return cannot("sin celular válido en el CRM (+57 y 10 dígitos)");
  if (await deps.optOuts.isOptedOut(ctx.tenantId, phone)) return cannot("pidió no recibir mensajes automáticos: hay que escribirle a mano");
  if (!isAllowedRecipient(deps.mode, phone, deps.allowlist)) return cannot("fuera de la lista de números de prueba");

  const { data } = clean;
  const stored: StoredSurgery = {
    ...data,
    id: deps.newId(),
    tenantId: ctx.tenantId,
    requester: ctx.requester,
    turnId: ctx.turnId,
    contactId: c.id,
    doctorName: `${data.treatment} ${fullName}`,
    doctorGreeting: `${data.treatment} ${firstSurname(c.lastName) || oneLine(c.firstName)}`,
    phone,
  };
  const params = buildTemplateParams(ctx.channel.surgery_template_params, templateVars(stored, ctx.channel));
  if (!params.ok) return { status: "invalid", errors: [`falta un dato que lleva la plantilla: ${params.missing}`] };

  // ¿Ya se le escribió por este paciente? Solo informa; si falla, lo dice.
  let previous: Record<string, unknown> = {};
  try {
    const since = new Date(deps.now().getTime() - SURGERY_REPEAT_DAYS * DAY_MS).toISOString();
    const wanted = normalizeForMatch(data.patient);
    const same = (await deps.surgeries.listSince(ctx.tenantId, since)).find(
      (r) => r.status !== "failed" && r.contact_id === c.id && normalizeForMatch(r.patient_name) === wanted
    );
    if (same) previous = { already_sent: { on: shortSpanishDate(bogotaDay(same.created_at!)), status: same.status } };
  } catch (err) {
    console.error("[surgery] envíos anteriores", safeError(err));
    previous = { repeat_check_failed: true };
  }

  await deps.kv.set(key(ctx.tenantId, stored.id), JSON.stringify(stored), SURGERY_PREVIEW_TTL_SECONDS);
  await deps.log("wa_surgery_prepared", { preview_id: stored.id, contact_id: c.id });
  return {
    status: "preview",
    preview_id: stored.id,
    expires_in_minutes: SURGERY_PREVIEW_TTL_SECONDS / 60,
    doctor: stored.doctorName,
    doctor_company: c.company || null,
    doctor_role: c.especialidad || c.jobtitle || null,
    phone_ending: phone.slice(-4),
    patient: data.patient,
    material: data.material,
    institution: data.institution,
    surgery_date: data.surgeryDate,
    ...previous,
    mode: deps.mode,
  };
}

export async function sendSurgery(ctx: SurgeryContext, input: { previewId: string }, deps: SurgeryDeps): Promise<Record<string, unknown>> {
  if (!deps.kv) return { status: "rejected", error: NO_KV };
  const id = oneLine(input.previewId);
  const reject = async (reason: string) => {
    await deps.log("wa_surgery_rejected", { preview_id: id || null, reason });
    return { status: "rejected", error: reason };
  };
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return reject("preview_id inválido: prepara el mensaje con prepare_surgery_confirmation.");
  const raw = await deps.kv.get(key(ctx.tenantId, id));
  if (!raw) return reject("Esa vista previa no existe, ya se usó o venció (30 min). Vuelve a prepararla.");
  let s: StoredSurgery;
  try {
    s = JSON.parse(raw) as StoredSurgery;
  } catch {
    return reject("Vista previa dañada. Vuelve a prepararla.");
  }
  if (s.tenantId !== ctx.tenantId || s.requester !== ctx.requester) return reject("Esa vista previa no es de esta conversación.");
  if (s.turnId === ctx.turnId) {
    return reject("Primero muéstrale la vista previa al usuario y espera su confirmación explícita en un mensaje nuevo.");
  }
  const params = buildTemplateParams(ctx.channel.surgery_template_params, templateVars(s, ctx.channel));
  if (!params.ok) return reject(`Falta un dato que lleva la plantilla: ${params.missing}. Vuelve a prepararla.`);
  if (await deps.optOuts.isOptedOut(ctx.tenantId, s.phone)) return reject("El médico pidió no recibir mensajes automáticos.");
  if (!(await deps.kv.getDel(key(ctx.tenantId, id)))) return reject("Esa vista previa ya se usó.");

  // La fila se crea ANTES de enviar: si no se puede guardar la respuesta del
  // médico, no tiene sentido preguntarle. En dry_run no se escribe nada.
  const dry = deps.mode === "dry_run";
  if (!dry) {
    try {
      await deps.surgeries.insert({
        id: s.id,
        tenant_id: ctx.tenantId,
        contact_id: s.contactId,
        doctor_name: s.doctorName,
        phone: s.phone,
        patient_name: s.patient,
        material: s.material,
        institution: s.institution,
        surgery_date: s.surgeryDate,
        status: "sending",
        mode: deps.mode === "sandbox" ? "sandbox" : "live",
        template_name: ctx.channel.surgery_template_name,
        requested_by: ctx.requester,
      });
    } catch (err) {
      console.error("[surgery] registro previo", safeError(err));
      return reject("No pude guardar el registro de la cirugía, así que no envié nada. Vuelve a prepararla.");
    }
  }

  const fail = async (reason: string) => {
    if (!dry) await deps.surgeries.markFailed(s.id, reason).catch((err) => console.error("[surgery] markFailed", safeError(err)));
    await deps.log("wa_surgery_not_sent", { surgery_id: s.id, reason });
    return { status: "not_sent", doctor: s.doctorName, patient: s.patient, reason };
  };

  let outcome: SendOutcome;
  try {
    outcome = await deps.send({
      channel: ctx.channel,
      to: s.phone,
      kind: "surgery",
      template: {
        name: ctx.channel.surgery_template_name || "",
        lang: ctx.channel.surgery_template_lang || "es",
        body: params.params,
        ...(ctx.channel.surgery_image_url ? { headerImageUrl: ctx.channel.surgery_image_url } : {}),
        quickReplyPayloads: [
          { index: SURGERY_BUTTONS.confirm, payload: surgeryPayload("confirm", s.id) },
          { index: SURGERY_BUTTONS.question, payload: surgeryPayload("question", s.id) },
        ],
      },
    });
  } catch (err) {
    if (err instanceof OutboundSendError && isOptOutError(err.info)) {
      await deps.optOuts.add(ctx.tenantId, s.phone, "api_error").catch(() => undefined);
    }
    return fail(err instanceof OutboundSendError ? err.message : safeError(err).message);
  }
  if (outcome.status === "blocked") return fail(outcome.reason);
  if (outcome.status === "dry_run") return { status: "dry_run", doctor: s.doctorName, patient: s.patient, mode: "dry_run" };

  // Ya salió: un error de aquí en adelante se registra, pero nunca se reenvía.
  try {
    await deps.surgeries.markSent(s.id, outcome.wamid);
  } catch (err) {
    console.error("[surgery] markSent", safeError(err));
  }
  try {
    await deps.outbound.insert({
      tenant_id: ctx.tenantId,
      kind: "surgery",
      contact_id: s.contactId,
      recipient_name: s.doctorName,
      phone: s.phone,
      template_name: ctx.channel.surgery_template_name,
      mode: outcome.mode,
      wamid: outcome.wamid,
      status: "accepted",
      requested_by: ctx.requester,
    });
  } catch (err) {
    console.error("[surgery] registro de envío", safeError(err));
  }
  await deps.log("wa_surgery_sent", { surgery_id: s.id, wamid: outcome.wamid });
  return { status: "sent", surgery_id: s.id, doctor: s.doctorName, patient: s.patient, mode: outcome.mode };
}

export async function listSurgeries(tenantId: string, deps: Pick<SurgeryDeps, "now" | "surgeries">) {
  const since = new Date(deps.now().getTime() - SURGERY_REPEAT_DAYS * DAY_MS).toISOString();
  const rows = await deps.surgeries.listSince(tenantId, since);
  return rows.map((r) => ({
    id: r.id,
    doctor: r.doctor_name,
    patient: r.patient_name,
    material: r.material,
    institution: r.institution ?? null,
    surgery_date: r.surgery_date ?? null,
    status: r.status,
    sent_on: r.created_at ? bogotaDay(r.created_at) : null,
    confirmed_at: r.responded_at ? bogotaDateTime(r.responded_at) : null,
    confirmed_via: r.response_source ?? null,
  }));
}

// ------------------------------------------------------------
// Respuesta del médico
// ------------------------------------------------------------

// Nota de evidencia. Distingue lo que el médico tocó de lo que el comercial
// registró a mano: no valen lo mismo como prueba.
export function confirmationNote(r: SurgeryRow, response: { source: "button" | "manual"; at: string }): string {
  const how =
    response.source === "button"
      ? `tocó el botón de confirmación el ${bogotaDateTime(response.at)}`
      : `aceptó escribiendo en el chat (registro manual del ${bogotaDateTime(response.at)})`;
  const parts = [
    `Cirugía confirmada por WhatsApp: ${r.doctor_name} aceptó el material`,
    `Paciente: ${r.patient_name}`,
    `Material: ${r.material}`,
    r.institution ? `Institución: ${r.institution}` : null,
    r.surgery_date ? `Fecha de la cirugía: ${longDate(r.surgery_date)}` : null,
    `Respuesta: ${how}`,
  ].filter(Boolean);
  return `${r.mode === "sandbox" ? "[Sandbox] " : ""}${parts.join(" · ")}`;
}

type ConfirmDeps = {
  surgeries: Pick<SurgeryRepo, "confirm" | "setHubspotError">;
  hubspot: Pick<HubSpotOutboundClient, "createNote"> | null;
  log(action: string, details: Record<string, unknown>): Promise<void>;
};

// Guarda la aceptación y deja la nota. `changed` = false si ya estaba
// confirmada: no se repite ni la nota ni el aviso.
export async function confirmSurgery(
  row: SurgeryRow,
  response: { source: "button" | "manual"; at: string; wamid?: string | null; by?: string | null },
  deps: ConfirmDeps
): Promise<{ changed: boolean; noted: boolean }> {
  const changed = await deps.surgeries.confirm(row.id, {
    response_source: response.source,
    response_wamid: response.wamid ?? null,
    responded_at: response.at,
    confirmed_by: response.by ?? null,
  });
  if (!changed) return { changed: false, noted: false };
  await deps.log("wa_surgery_confirmed", { surgery_id: row.id, source: response.source });
  try {
    if (!deps.hubspot) throw new Error("sin HubSpot");
    await deps.hubspot.createNote({ contactId: row.contact_id, body: confirmationNote(row, response) });
    return { changed: true, noted: true };
  } catch (err) {
    const message = safeError(err).message;
    console.error("[surgery] nota de confirmación", safeError(err));
    await deps.surgeries.setHubspotError(row.id, message).catch(() => undefined);
    await deps.log("wa_surgery_note_failed", { surgery_id: row.id, error: message });
    return { changed: true, noted: false };
  }
}

// El comercial dice que el médico aceptó escribiendo en el chat.
export async function recordSurgery(ctx: SurgeryContext, input: { surgeryId: string }, deps: SurgeryDeps): Promise<Record<string, unknown>> {
  const id = oneLine(input.surgeryId);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { status: "error", error: "Usa el id exacto de list_surgery_confirmations." };
  const row = await deps.surgeries.get(ctx.tenantId, id);
  if (!row) return { status: "error", error: "No encontré esa cirugía. Usa list_surgery_confirmations." };
  const summary = { doctor: row.doctor_name, patient: row.patient_name };
  const r = await confirmSurgery(row, { source: "manual", at: deps.now().toISOString(), by: ctx.requester }, deps);
  if (!r.changed) return { status: "already_confirmed", ...summary };
  return { status: "confirmed", ...summary, crm_note: r.noted ? "creada" : "no se pudo crear la nota en HubSpot" };
}

export type SurgeryReplyDeps = {
  surgeries: Pick<SurgeryRepo, "get" | "confirm" | "markQuestion" | "markReplied" | "setHubspotError">;
  hubspot(): Promise<Pick<HubSpotOutboundClient, "createNote"> | null>;
  notify(requester: string | null, text: string): Promise<void>;
  log(action: string, details: Record<string, unknown>): Promise<void>;
  now(): Date;
};

export type SurgeryReplyResult = "surgery_confirmed" | "surgery_question" | "surgery_duplicate" | "surgery_unknown";

const RECORD_HINT = "Si acepta por escrito, dímelo y lo dejo registrado.";

// El médico tocó un botón de la plantilla. `from` debe ser el número al que se
// le escribió: es parte de la evidencia.
export async function handleSurgeryButton(
  tenantId: string,
  tap: { answer: "confirm" | "question"; id: string; from: string; wamid?: string | null; timestamp?: string | number | null },
  deps: SurgeryReplyDeps
): Promise<SurgeryReplyResult> {
  const row = await deps.surgeries.get(tenantId, tap.id);
  if (!row || digitsOnly(row.phone) !== digitsOnly(tap.from)) {
    await deps.log("wa_surgery_reply_unknown", { surgery_id: tap.id, reason: row ? "otro número" : "no existe" });
    return "surgery_unknown";
  }
  const what = `*${row.doctor_name}*`;
  const details = `Paciente: ${row.patient_name} · ${row.material}${row.institution ? ` · ${row.institution}` : ""}`;

  if (tap.answer === "question") {
    if (!(await deps.surgeries.markQuestion(row.id))) return "surgery_duplicate";
    await deps.log("wa_surgery_question", { surgery_id: row.id });
    await deps.notify(row.requested_by || null, `❓ ${what} tiene una pregunta sobre la cirugía.\n${details}\nRespóndele desde tu WhatsApp. ${RECORD_HINT}`);
    return "surgery_question";
  }

  const seconds = Number(tap.timestamp);
  const at = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : deps.now().toISOString();
  const hubspot = await deps.hubspot().catch(() => null);
  const r = await confirmSurgery(row, { source: "button", at, wamid: tap.wamid ?? null }, { surgeries: deps.surgeries, hubspot, log: deps.log });
  if (!r.changed) return "surgery_duplicate";
  await deps.notify(
    row.requested_by || null,
    `✅ ${what} confirmó la cirugía (${bogotaDateTime(at)}).\n${details}\n` +
      (r.noted ? "Dejé la evidencia en su contacto de HubSpot." : "La confirmación quedó guardada, pero no pude dejar la nota en HubSpot.")
  );
  return "surgery_confirmed";
}

// El médico escribió en el chat en vez de tocar un botón. No se lee ni se
// guarda el texto: solo se avisa, una vez por cirugía. true si había alguna.
export async function handleSurgeryChatReply(tenantId: string, from: string, deps: SurgeryReplyDeps): Promise<boolean> {
  const since = new Date(deps.now().getTime() - SURGERY_REPLY_DAYS * DAY_MS).toISOString();
  const rows = await deps.surgeries.markReplied(tenantId, `+${digitsOnly(from)}`, since);
  if (rows.length === 0) return false;
  await deps.log("wa_surgery_chat_reply", { surgery_ids: rows.map((r) => r.id) });
  const patients = rows.map((r) => r.patient_name).join(", ");
  await deps.notify(
    rows[0].requested_by || null,
    `💬 *${rows[0].doctor_name}* te escribió y tiene pendiente confirmar la cirugía de ${patients}. Míralo en tu WhatsApp (yo no leo ese chat). ${RECORD_HINT}`
  );
  return true;
}
