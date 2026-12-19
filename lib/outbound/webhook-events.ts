import { safeError } from "../safe-error";
import { handleFollowupDeliveryFailure, type FollowupHubSpot, type FollowupRepo } from "./followups";
import { describeSendError, isOptOutError, maskPhone, retryAdvice, type SendErrorInfo } from "./recipients";
import { handleSurgeryButton, handleSurgeryChatReply, type SurgeryReplyDeps, type SurgeryReplyResult, type SurgeryRepo } from "./surgery";
import { OPT_OUT_PAYLOAD, parseSurgeryPayload, type OptOutSource, type OutboundMessageRow, type OutboundMessageStatus } from "./types";

// ============================================================
// Webhook del canal de salida (formato "kapso" de Kapso)
// ============================================================
// Lo que llega del número del comercial NUNCA va al agente: aquí no se
// importa processMessage ni se ejecutan herramientas. Solo:
//   - delivered / read / failed → estado del envío (por wamid)
//   - failed de un seguimiento → reabre la tarea y avisa (ver followups.ts)
//   - failed de una visita virtual → nota en el contacto y aviso a quien la pidió
//   - botón de baja / marketing_preference_changed → lista de bajas; si la
//     baja es nueva, nota en el contacto de HubSpot y aviso al comercial
//   - botones de la confirmación de cirugía → evidencia, nota y aviso; si el
//     médico escribe en vez de tocar un botón, solo se avisa (sin el texto)
//   - mensajes recibidos y ecos de la app del comercial → solo metadatos
// Por coexistencia, a este webhook llega TODO lo que el comercial chatea; por
// eso no se guarda el texto de ningún mensaje.

type Json = Record<string, unknown>;

export type KapsoDelivery = { event: string; payload: Json };

// Un envío suelto trae el evento en X-Webhook-Event; uno en lote viene como
// { type, batch: true, data: [...] }. El formato "meta" (entry[]) no se usa
// en este webhook y se ignora.
export function parseKapsoDeliveries(body: unknown, headerEvent: string | null): KapsoDelivery[] {
  const b = body as Json | null;
  if (!b || typeof b !== "object") return [];
  if (Array.isArray(b.entry)) return [];
  if (b.batch === true && Array.isArray(b.data)) {
    const event = String(b.type || headerEvent || "");
    return (b.data as Json[]).filter((p) => p && typeof p === "object").map((payload) => ({ event, payload }));
  }
  return [{ event: String(headerEvent || b.event || b.type || ""), payload: b }];
}

// phone_number_id del número que generó el evento (para hallar el canal y su secreto).
export function phoneNumberIdOf(body: unknown): string | null {
  const b = body as {
    phone_number_id?: unknown;
    data?: Array<{ phone_number_id?: unknown }>;
    entry?: Array<{ changes?: Array<{ value?: { metadata?: { phone_number_id?: unknown } } }> }>;
  } | null;
  const v = b?.phone_number_id ?? b?.data?.[0]?.phone_number_id ?? b?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
  return v != null && v !== "" ? String(v) : null;
}

type KapsoMessage = {
  id?: string;
  from?: string;
  to?: string;
  type?: string;
  timestamp?: string | number;
  button?: { payload?: string; text?: string };
  interactive?: { button_reply?: { id?: string; title?: string } };
  errors?: Array<{ code?: number | string; title?: string; message?: string; error_data?: { details?: string } }>;
  kapso?: {
    direction?: string;
    origin?: string;
    statuses?: Array<{ status?: string; errors?: Array<{ code?: number | string; title?: string; message?: string; error_data?: { details?: string } }> }>;
  };
};

// Error del último estado "failed" del mensaje.
export function failureOf(msg: KapsoMessage | undefined): SendErrorInfo {
  const statuses = msg?.kapso?.statuses || [];
  const failed = [...statuses].reverse().find((s) => s?.status === "failed");
  const e = failed?.errors?.[0] || msg?.errors?.[0];
  if (!e) return { message: "Meta no indicó el motivo" };
  return { code: e.code, title: e.title, message: e.error_data?.details || e.message };
}

export function isOptOutReply(msg: KapsoMessage | undefined): boolean {
  return msg?.button?.payload === OPT_OUT_PAYLOAD || msg?.interactive?.button_reply?.id === OPT_OUT_PAYLOAD;
}

const RANK: Record<OutboundMessageStatus, number> = { accepted: 0, delivered: 1, read: 2, failed: 3 };

// Lógica de marketing_preference_changed sobre la fila actual de bajas.
// Devuelve la escritura a hacer, o null si el evento es viejo o no aplica.
export function decideMarketingPreference(
  existing: { source: OptOutSource; active: boolean; sequence: number | null } | null,
  status: "stopped" | "resumed",
  sequence: number | null
): { active: boolean; source: OptOutSource; sequence: number | null } | null {
  if (existing && existing.source !== "marketing_preference") {
    // Baja por botón, por error de la API o manual: un "resumed" no la quita.
    return status === "stopped" && !existing.active ? { active: true, source: existing.source, sequence } : null;
  }
  if (existing && existing.sequence != null && sequence != null && sequence <= existing.sequence) return null;
  if (!existing && status === "resumed") return null;
  return { active: status === "stopped", source: "marketing_preference", sequence };
}

export type OutboundMessageRepo = {
  findByWamid(wamid: string): Promise<(OutboundMessageRow & { id: string }) | null>;
  // Último envío a ese número: de ahí sale el contacto que se dio de baja.
  findLatestByPhone(tenantId: string, phone: string): Promise<(OutboundMessageRow & { id: string }) | null>;
  update(id: string, patch: Partial<OutboundMessageRow>): Promise<void>;
};

export type WebhookDeps = {
  // Tenant del canal que recibió el evento (null si llegó por el sandbox).
  tenantId: string | null;
  messages: OutboundMessageRepo;
  followups: Pick<FollowupRepo, "findByWamid" | "update">;
  surgeries: Omit<SurgeryRepo, "insert" | "listSince" | "markSent">;
  hubspotFor(tenantId: string): Promise<FollowupHubSpot | null>;
  optOuts: {
    add(tenantId: string, phone: string, source: OptOutSource): Promise<boolean>;
    applyMarketingPreference(
      tenantId: string,
      phone: string,
      status: "stopped" | "resumed",
      sequence: number | null
    ): Promise<{ applied: boolean; newOptOut: boolean }>;
  };
  // Aviso por el número del agente a quienes reciben los avisos del tenant y,
  // si se indica, también a `phone` (quien pidió el envío).
  notify(tenantId: string, phone: string | null, text: string): Promise<void>;
  log(tenantId: string | null, action: string, details: Json): Promise<void>;
  now(): Date;
  sleep(ms: number): Promise<void>;
};

export type EventResult =
  | "status_updated"
  | "status_stale"
  | "failure_handled"
  | "failure_duplicate"
  | "unknown_wamid"
  | "echo_ignored"
  | "inbound_ignored"
  | "opt_out"
  | SurgeryReplyResult
  | "surgery_chat_reply"
  | "preference_applied"
  | "preference_ignored"
  | "ignored";

function surgeryReplyDeps(tenantId: string, deps: WebhookDeps): SurgeryReplyDeps {
  return {
    surgeries: deps.surgeries,
    hubspot: () => deps.hubspotFor(tenantId),
    notify: (requester, text) => deps.notify(tenantId, requester, text),
    log: (action, details) => deps.log(tenantId, action, details),
    now: deps.now,
  };
}

export async function handleKapsoEvent(d: KapsoDelivery, deps: WebhookDeps): Promise<EventResult> {
  const msg = d.payload.message as KapsoMessage | undefined;

  switch (d.event) {
    case "whatsapp.message.delivered":
    case "whatsapp.message.read":
    case "whatsapp.message.failed":
      return handleStatus(d.event.split(".").pop() as "delivered" | "read" | "failed", msg, deps);

    case "whatsapp.message.received":
    case "whatsapp.message.sent": {
      // Eco de lo que el comercial escribe desde su app, o cualquier saliente.
      if (msg?.kapso?.origin === "business_app" || msg?.kapso?.direction === "outbound" || d.event === "whatsapp.message.sent") {
        await deps.log(deps.tenantId, "wa_outbound_echo_ignored", { wamid: msg?.id ?? null, origin: msg?.kapso?.origin ?? null });
        return "echo_ignored";
      }
      if (isOptOutReply(msg) && deps.tenantId && msg?.from) {
        const isNew = await deps.optOuts.add(deps.tenantId, msg.from, "button");
        await deps.log(deps.tenantId, "wa_opt_out", { source: "button", phone: maskPhone(msg.from), wamid: msg.id ?? null });
        if (isNew) await announceOptOut(deps.tenantId, msg.from, deps);
        return "opt_out";
      }
      const tap = parseSurgeryPayload(msg?.button?.payload ?? msg?.interactive?.button_reply?.id);
      if (tap && deps.tenantId && msg?.from) {
        return handleSurgeryButton(
          deps.tenantId,
          { ...tap, from: msg.from, wamid: msg.id ?? null, timestamp: msg.timestamp ?? null },
          surgeryReplyDeps(deps.tenantId, deps)
        );
      }
      // Solo metadatos: nunca el texto, nunca al agente.
      await deps.log(deps.tenantId, "wa_outbound_inbound_ignored", {
        wamid: msg?.id ?? null,
        type: msg?.type ?? null,
        origin: msg?.kapso?.origin ?? null,
        from: maskPhone(msg?.from),
      });
      if (deps.tenantId && msg?.from && (await handleSurgeryChatReply(deps.tenantId, msg.from, surgeryReplyDeps(deps.tenantId, deps)))) {
        return "surgery_chat_reply";
      }
      return "inbound_ignored";
    }

    case "whatsapp.contact.marketing_preference_changed": {
      const contact = d.payload.contact as { wa_id?: string } | undefined;
      const pref = d.payload.marketing_preference as { status?: string; sequence?: number | string } | undefined;
      const status = pref?.status === "stopped" || pref?.status === "resumed" ? pref.status : null;
      if (!deps.tenantId || !contact?.wa_id || !status) return "preference_ignored";
      const seq = pref?.sequence != null && Number.isFinite(Number(pref.sequence)) ? Number(pref.sequence) : null;
      const { applied, newOptOut } = await deps.optOuts.applyMarketingPreference(deps.tenantId, contact.wa_id, status, seq);
      await deps.log(deps.tenantId, "wa_marketing_preference", { status, sequence: seq, applied, phone: maskPhone(contact.wa_id) });
      if (newOptOut) await announceOptOut(deps.tenantId, contact.wa_id, deps);
      return applied ? "preference_applied" : "preference_ignored";
    }

    default:
      return "ignored";
  }
}

export const OPT_OUT_NOTE =
  "El contacto pidió no recibir más mensajes automáticos por WhatsApp. Ya no se le enviarán seguimientos automáticos ni visitas virtuales.";

// Baja nueva: nota en el contacto de HubSpot y aviso al comercial por el
// número del agente. La baja ya quedó guardada: si algo de esto falla, se
// registra y se sigue, y el aviso nunca dice que hay nota si no la hay.
async function announceOptOut(tenantId: string, phone: string, deps: WebhookDeps): Promise<void> {
  let last: OutboundMessageRow | null = null;
  let noted = false;
  try {
    last = await deps.messages.findLatestByPhone(tenantId, phone);
    const hubspot = last?.contact_id ? await deps.hubspotFor(tenantId) : null;
    if (last?.contact_id && hubspot) {
      await hubspot.createNote({ contactId: last.contact_id, body: OPT_OUT_NOTE });
      noted = true;
    }
  } catch (err) {
    console.error("[kapso-outbound] nota de baja", safeError(err));
    await deps.log(tenantId, "wa_opt_out_note_failed", { contact_id: last?.contact_id ?? null, error: safeError(err) });
  }
  const number = `+${phone.replace(/\D/g, "")}`;
  const who = last?.recipient_name ? `*${last.recipient_name}* (${number})` : `El número ${number}`;
  await deps.notify(
    tenantId,
    null,
    `🔕 ${who} pidió no recibir más mensajes automáticos. Ya no le saldrán seguimientos ni visitas virtuales.` +
      (noted ? " Dejé la nota en su contacto de HubSpot." : " No pude dejar la nota en HubSpot.")
  );
}

export function visitFailureNote(pieceTitle: string | null | undefined, reason: string): string {
  return `La visita virtual por WhatsApp${pieceTitle ? ` (${pieceTitle})` : ""} no se entregó: ${reason}.`;
}

// Al enviar, la visita deja en el contacto una nota de "enviada". Si después
// WhatsApp reporta el fallo, otra nota lo aclara. Devuelve si quedó escrita.
async function noteVisitFailure(row: OutboundMessageRow, reason: string, deps: WebhookDeps): Promise<boolean> {
  if (!row.contact_id) return false;
  try {
    const hubspot = await deps.hubspotFor(row.tenant_id);
    if (!hubspot) return false;
    const body = visitFailureNote(row.piece_title, reason);
    await hubspot.createNote({ contactId: row.contact_id, body: row.mode === "sandbox" ? `[Sandbox] ${body}` : body });
    return true;
  } catch (err) {
    console.error("[kapso-outbound] nota de visita no entregada", safeError(err));
    await deps.log(row.tenant_id, "wa_vv_failure_note_failed", { contact_id: row.contact_id, error: safeError(err) });
    return false;
  }
}

async function handleStatus(status: "delivered" | "read" | "failed", msg: KapsoMessage | undefined, deps: WebhookDeps): Promise<EventResult> {
  const wamid = msg?.id;
  if (!wamid) return "ignored";
  let row = await deps.messages.findByWamid(wamid);
  // Un fallo de un envío nuestro puede llegar antes de que terminemos de
  // registrarlo: reintentamos la búsqueda unos segundos. Los estados de lo que
  // el comercial manda desde su app (business_app) no son nuestros.
  if (!row && status === "failed" && msg?.kapso?.origin !== "business_app") {
    for (let i = 0; i < 3 && !row; i++) {
      await deps.sleep(2000);
      row = await deps.messages.findByWamid(wamid);
    }
  }
  if (!row) return "unknown_wamid";
  if (deps.tenantId && row.tenant_id !== deps.tenantId) return "unknown_wamid";

  if (status !== "failed") {
    if (RANK[status] <= RANK[row.status]) return "status_stale";
    await deps.messages.update(row.id, { status });
    return "status_updated";
  }

  if (row.failure_notified_at) return "failure_duplicate";
  const err = failureOf(msg);
  const reason = describeSendError(err);
  await deps.messages.update(row.id, { status: "failed", error: err, failure_notified_at: deps.now().toISOString() });
  if (isOptOutError(err)) await deps.optOuts.add(row.tenant_id, row.phone, "api_error").catch(() => undefined);

  if (row.kind === "followup") {
    const fu = await deps.followups.findByWamid(wamid);
    const hubspot = await deps.hubspotFor(row.tenant_id);
    if (fu && fu.status === "sent" && hubspot) {
      await handleFollowupDeliveryFailure(fu, reason, {
        repo: deps.followups as FollowupRepo,
        hubspot,
        notifyOwner: (text) => deps.notify(row!.tenant_id, null, text),
        log: (action, details) => deps.log(row!.tenant_id, action, details),
      });
    } else {
      await deps.notify(row.tenant_id, null, `⚠️ El WhatsApp de seguimiento a ${row.recipient_name || "un contacto"} (${row.phone}) no se entregó: ${reason}.`);
    }
  } else if (row.kind === "surgery") {
    const surgery = await deps.surgeries.findByWamid(wamid);
    if (surgery) await deps.surgeries.markFailed(surgery.id, reason);
    const advice = retryAdvice(err);
    await deps.notify(
      row.tenant_id,
      row.requested_by || null,
      `⚠️ El mensaje de la cirugía${surgery ? ` de ${surgery.patient_name}` : ""} a ${row.recipient_name || "un médico"} (${row.phone}) no se entregó: ${reason}.` +
        (advice ? ` ${advice}` : " Escríbele a mano para no frenar el despacho.")
    );
  } else {
    const piece = row.piece_title ? `«${row.piece_title}» ` : "";
    const noted = await noteVisitFailure(row, reason, deps);
    const advice = retryAdvice(err);
    await deps.notify(
      row.tenant_id,
      row.requested_by || null,
      `⚠️ La visita virtual ${piece}a ${row.recipient_name || "un contacto"} (${row.phone}) no se entregó: ${reason}.` +
        (advice ? ` ${advice}` : "") +
        (noted ? " Dejé la nota en su contacto de HubSpot." : " No pude dejar la nota en HubSpot: ahí figura como enviada.")
    );
  }
  await deps.log(row.tenant_id, "wa_outbound_failed", { wamid, kind: row.kind, reason });
  return "failure_handled";
}

// Procesa todas las entregas; un error en una no frena las demás.
export async function handleKapsoDeliveries(deliveries: KapsoDelivery[], deps: WebhookDeps): Promise<EventResult[]> {
  const out: EventResult[] = [];
  for (const d of deliveries) {
    try {
      out.push(await handleKapsoEvent(d, deps));
    } catch (err) {
      console.error("[kapso-outbound] evento", d.event, safeError(err));
      out.push("ignored");
    }
  }
  return out;
}
