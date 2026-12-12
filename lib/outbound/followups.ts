import { safeError } from "../safe-error";
import { tryLock, type KvStore } from "./kv";
import { isAllowedRecipient, type OutboundMode } from "./mode";
import {
  buildTemplateParams,
  firstNameOf,
  isOptOutError,
  pickWhatsAppMobile,
} from "./recipients";
import { isStale } from "./schedule";
import { OutboundSendError, type SendOutcome, type SendRequest } from "./sender";
import type { HubSpotOutboundClient } from "./hubspot-client";
import {
  OPT_OUT_PAYLOAD,
  type FollowupRow,
  type OptOutSource,
  type OutboundChannel,
  type OutboundMessageRow,
} from "./types";

// ============================================================
// Flujo 1: seguimiento automático de propuesta
// ============================================================
// check-deals crea la tarea "Enviar WhatsApp de seguimiento a …" y una fila
// en wa_followups. El cron send-followups toma las vencidas y, por cada una:
//   1. reclama la fila (scheduled → sending, atómico) + lock en Upstash
//   2. relee la tarea: si ya no está NOT_STARTED o no existe → skipped
//   3. valida celular (+573…) y lista de bajas → si falla, skipped (tarea abierta)
//   4. envía la plantilla desde el número del comercial
//   5. Kapso aceptó → sent + wamid; completa la tarea y deja nota en HubSpot
//      Kapso rechazó → failed; la tarea NO se toca; aviso al comercial
// Un fallo que Meta reporta después (webhook) reabre la tarea: ver
// handleFollowupDeliveryFailure.

export type FollowupRepo = {
  // scheduled con due_at <= untilIso, del más antiguo al más nuevo.
  listDue(tenantId: string, untilIso: string, limit: number): Promise<FollowupRow[]>;
  // scheduled → sending (attempts = el valor dado) solo si sigue scheduled.
  // true si lo tomamos.
  claim(id: string, attempts: number): Promise<boolean>;
  update(id: string, patch: Partial<FollowupRow>): Promise<void>;
  // scheduled con due_at <= untilIso (para el resumen y list_followups).
  listScheduled(tenantId: string, untilIso: string): Promise<FollowupRow[]>;
  // scheduled → cancelled solo si es del tenant y sigue scheduled.
  cancel(tenantId: string, id: string): Promise<FollowupRow | null>;
  findByWamid(wamid: string): Promise<FollowupRow | null>;
};

export type OptOutRepo = {
  isOptedOut(tenantId: string, phone: string): Promise<boolean>;
  // true si la baja es nueva (false si el número ya estaba de baja).
  add(tenantId: string, phone: string, source: OptOutSource, sequence?: number | null): Promise<boolean>;
};

export type OutboundRepo = {
  insert(row: OutboundMessageRow): Promise<void>;
};

export type FollowupHubSpot = Pick<HubSpotOutboundClient, "getTask" | "setTaskStatus" | "createNote" | "getContact">;

export type FollowupDeps = {
  now(): Date;
  mode: OutboundMode;
  repo: FollowupRepo;
  optOuts: OptOutRepo;
  outbound: OutboundRepo;
  hubspot: FollowupHubSpot;
  kv: KvStore | null;
  send(req: SendRequest): Promise<SendOutcome>;
  // Aviso al comercial por el número del agente.
  notifyOwner(text: string): Promise<void>;
  log(action: string, details: Record<string, unknown>): Promise<void>;
};

export type FollowupOutcome =
  | { result: "sent"; wamid: string; hubspotError?: string }
  | { result: "skipped"; reason: string }
  | { result: "failed"; error: string }
  | { result: "held"; reason: string }
  | { result: "dry_run"; to: string }
  | { result: "busy" }
  | { result: "error"; error: string };

const LOCK_TTL_SECONDS = 300;

export function senderLabel(channel: Pick<OutboundChannel, "sender_label">): string {
  return channel.sender_label?.trim() || "el comercial";
}

function who(firstName: string | null | undefined, company: string | null | undefined): string {
  const name = firstName?.trim() || "el contacto";
  return company?.trim() ? `${name} de ${company.trim()}` : name;
}

// Sin el wamid: la nota es para el comercial; el wamid queda en wa_outbound_messages.
export function followupNoteBody(channel: OutboundChannel, templateName: string, mode: "sandbox" | "live"): string {
  const base = `WhatsApp de seguimiento enviado automáticamente desde el número de ${senderLabel(channel)} · plantilla ${templateName}`;
  return mode === "sandbox" ? `[Sandbox] ${base}` : base;
}

export async function processFollowup(row: FollowupRow, channel: OutboundChannel, deps: FollowupDeps): Promise<FollowupOutcome> {
  const dry = deps.mode === "dry_run";
  const lockKey = `wa:fu:${row.tenant_id}:${row.hubspot_task_id}`;
  if (!(await tryLock(deps.kv, lockKey, LOCK_TTL_SECONDS))) return { result: "busy" };

  // En dry_run no se escribe nada en wa_followups: solo se registra.
  const update = async (patch: Partial<FollowupRow>) => {
    if (!dry) await deps.repo.update(row.id, patch);
  };
  const skip = async (reason: string): Promise<FollowupOutcome> => {
    await update({ status: "skipped", skip_reason: reason });
    await deps.log(dry ? "wa_followup_dry_run_skip" : "wa_followup_skipped", { followup_id: row.id, task_id: row.hubspot_task_id, reason });
    return { result: "skipped", reason };
  };

  if (!dry && !(await deps.repo.claim(row.id, (row.attempts || 0) + 1))) return { result: "busy" };

  let phone: string | null = null;
  let firstName: string | null = row.first_name;
  let company: string | null = row.company;
  let templateName = channel.followup_template_name || "";
  let outcome: SendOutcome;

  try {
    if (isStale(row.due_at, deps.now())) return await skip("stale");

    const task = await deps.hubspot.getTask(row.hubspot_task_id);
    if (!task) return await skip("task_not_found");
    if (task.status !== "NOT_STARTED") return await skip(`task_${task.status.toLowerCase()}`);

    // El celular se relee del contacto (pudo corregirse después de crear la
    // tarea); si no se puede leer, queda el guardado al crearla.
    const contact = row.contact_id ? await deps.hubspot.getContact(row.contact_id) : null;
    phone = pickWhatsAppMobile(contact?.mobile, contact?.phone, row.phone);
    if (!phone) return await skip("no_mobile");
    if (await deps.optOuts.isOptedOut(row.tenant_id, phone)) return await skip("opted_out");

    firstName = firstNameOf(contact?.firstName) || row.first_name;
    company = contact?.company || row.company;
    const params = buildTemplateParams(channel.followup_template_params, {
      first_name: firstName,
      company,
      sender_label: channel.sender_label,
    });
    if (!params.ok) return await skip(`missing_${params.missing}`);

    templateName = channel.followup_template_name || "";
    try {
      outcome = await deps.send({
        channel,
        to: phone,
        kind: "followup",
        template: {
          name: templateName,
          lang: channel.followup_template_lang || "es",
          body: params.params,
          quickReplyPayloads:
            channel.opt_out_button_index != null ? [{ index: channel.opt_out_button_index, payload: OPT_OUT_PAYLOAD }] : [],
        },
      });
    } catch (err) {
      const message = err instanceof OutboundSendError ? err.message : safeError(err).message;
      if (err instanceof OutboundSendError && isOptOutError(err.info)) {
        await deps.optOuts.add(row.tenant_id, phone, "api_error").catch(() => undefined);
      }
      await update({ status: "failed", error: message, phone });
      await deps.log("wa_followup_failed", { followup_id: row.id, task_id: row.hubspot_task_id, error: message });
      await deps.notifyOwner(
        `⚠️ No pude enviar el WhatsApp de seguimiento a ${who(firstName, company)} (${phone}): ${message}. La tarea sigue abierta en HubSpot.`
      );
      return { result: "failed", error: message };
    }
  } catch (err) {
    // Error leyendo HubSpot o Supabase antes de enviar: se devuelve a la cola.
    const e = safeError(err);
    await update({ status: "scheduled", error: e.message }).catch(() => undefined);
    await deps.log("wa_followup_error", { followup_id: row.id, task_id: row.hubspot_task_id, error: e.message, status: e.status ?? null });
    return { result: "error", error: e.message };
  }

  if (outcome.status === "blocked") {
    // Fuera de la lista de prueba, modo off o canal incompleto: no se consume.
    await update({ status: "scheduled" });
    await deps.log("wa_followup_held", { followup_id: row.id, task_id: row.hubspot_task_id, reason: outcome.reason });
    return { result: "held", reason: outcome.reason };
  }
  if (outcome.status === "dry_run") {
    await deps.log("wa_followup_dry_run", { followup_id: row.id, task_id: row.hubspot_task_id, to: phone, template: templateName });
    return { result: "dry_run", to: phone };
  }

  // Kapso aceptó. A partir de aquí nada puede reenviar: primero queda `sent`.
  const wamid = outcome.wamid;
  const step = async (label: string, fn: () => Promise<unknown>, errors: string[]) => {
    try {
      await fn();
    } catch (err) {
      const msg = `${label}: ${safeError(err).message}`;
      errors.push(msg);
      console.error("[followups]", msg);
    }
  };
  const errors: string[] = [];
  const hubspotErrors: string[] = [];
  await step("supabase", () => deps.repo.update(row.id, { status: "sent", wamid, sent_at: deps.now().toISOString(), phone, error: null }), errors);
  await step(
    "registro de envío",
    () =>
      deps.outbound.insert({
        tenant_id: row.tenant_id,
        kind: "followup",
        followup_id: row.id,
        contact_id: row.contact_id,
        deal_id: row.deal_id,
        recipient_name: who(firstName, company),
        phone: phone!,
        template_name: templateName,
        mode: outcome.mode,
        wamid,
        status: "accepted",
      }),
    errors
  );
  await step("completar la tarea", () => deps.hubspot.setTaskStatus(row.hubspot_task_id, "COMPLETED"), hubspotErrors);
  if (row.contact_id || row.deal_id) {
    await step(
      "crear la nota",
      () => deps.hubspot.createNote({ contactId: row.contact_id, dealId: row.deal_id, body: followupNoteBody(channel, templateName, outcome.mode) }),
      hubspotErrors
    );
  }
  await deps.log("wa_followup_sent", { followup_id: row.id, task_id: row.hubspot_task_id, wamid, mode: outcome.mode, errors: [...errors, ...hubspotErrors] });

  if (hubspotErrors.length > 0) {
    const hubspotError = hubspotErrors.join(" · ");
    await step("supabase", () => deps.repo.update(row.id, { hubspot_error: hubspotError }), errors);
    await deps.notifyOwner(
      `Envié el WhatsApp de seguimiento a ${who(firstName, company)} (${phone}), pero no pude actualizar HubSpot (${hubspotError}). Cierra la tarea a mano.`
    );
    return { result: "sent", wamid, hubspotError };
  }
  return { result: "sent", wamid };
}

export type RunSummary = {
  tenant: string;
  due: number;
  sent: number;
  skipped: number;
  failed: number;
  held: number;
  dryRun: number;
  busy: number;
  errors: number;
  pending: number;
};

// Procesa los seguimientos vencidos de un tenant, de uno en uno (respeta el
// límite de HubSpot) y hasta `deadline`; lo que no alcance queda scheduled.
export async function runFollowupsForTenant(
  channel: OutboundChannel,
  deps: FollowupDeps,
  opts: { deadline: number; limit?: number }
): Promise<RunSummary> {
  const summary: RunSummary = { tenant: channel.tenant_id, due: 0, sent: 0, skipped: 0, failed: 0, held: 0, dryRun: 0, busy: 0, errors: 0, pending: 0 };
  const rows = await deps.repo.listDue(channel.tenant_id, deps.now().toISOString(), opts.limit ?? 50);
  summary.due = rows.length;
  for (let i = 0; i < rows.length; i++) {
    if (Date.now() > opts.deadline) {
      summary.pending = rows.length - i;
      break;
    }
    const r = await processFollowup(rows[i], channel, deps);
    if (r.result === "sent") summary.sent++;
    else if (r.result === "skipped") summary.skipped++;
    else if (r.result === "failed") summary.failed++;
    else if (r.result === "held") summary.held++;
    else if (r.result === "dry_run") summary.dryRun++;
    else if (r.result === "busy") summary.busy++;
    else summary.errors++;
  }
  return summary;
}

// ------------------------------------------------------------
// Fallo reportado después por el webhook (whatsapp.message.failed)
// ------------------------------------------------------------
// La tarea ya se había completado al aceptar Kapso el envío. Se reabre (vuelve
// a NOT_STARTED con su fecha original, así sale como vencida en el resumen),
// se deja una nota, se avisa al comercial y no se reintenta solo.
export async function handleFollowupDeliveryFailure(
  row: FollowupRow,
  reason: string,
  deps: Pick<FollowupDeps, "repo" | "hubspot" | "notifyOwner" | "log">
): Promise<void> {
  const hubspotErrors: string[] = [];
  try {
    await deps.hubspot.setTaskStatus(row.hubspot_task_id, "NOT_STARTED");
  } catch (err) {
    hubspotErrors.push(`reabrir la tarea: ${safeError(err).message}`);
  }
  if (row.contact_id || row.deal_id) {
    try {
      await deps.hubspot.createNote({
        contactId: row.contact_id,
        dealId: row.deal_id,
        body: `El WhatsApp de seguimiento no se entregó: ${reason}`,
      });
    } catch (err) {
      hubspotErrors.push(`crear la nota: ${safeError(err).message}`);
    }
  }
  await deps.repo.update(row.id, {
    status: "failed",
    error: reason,
    ...(hubspotErrors.length ? { hubspot_error: hubspotErrors.join(" · ") } : {}),
  });
  await deps.log("wa_followup_delivery_failed", { followup_id: row.id, task_id: row.hubspot_task_id, reason, hubspot_errors: hubspotErrors });
  const tail = hubspotErrors.length
    ? ` No pude reabrir la tarea en HubSpot (${hubspotErrors.join(" · ")}): revísala a mano.`
    : " Reabrí la tarea en HubSpot para que le hagas el seguimiento por otro medio.";
  await deps.notifyOwner(
    `⚠️ El WhatsApp de seguimiento a ${who(row.first_name, row.company)} (${row.phone || "sin número"}) no se entregó: ${reason}.${tail}`
  );
}

// ------------------------------------------------------------
// Resumen diario: qué sale hoy y qué se saltará
// ------------------------------------------------------------

export type FollowupPreview = {
  willSend: FollowupRow[];
  willSkip: Array<{ row: FollowupRow; reason: string }>;
};

const SKIP_LABELS: Record<string, string> = {
  no_mobile: "sin celular",
  opted_out: "se dio de baja",
  not_in_allowlist: "fuera de la lista de prueba",
};

type PredictDeps = { mode: OutboundMode; allowlist: Set<string>; optOuts: Pick<OptOutRepo, "isOptedOut"> };

async function predictSkip(tenantId: string, rawPhone: string | null, deps: PredictDeps): Promise<string | null> {
  const phone = pickWhatsAppMobile(rawPhone);
  if (!phone) return "no_mobile";
  if (await deps.optOuts.isOptedOut(tenantId, phone)) return "opted_out";
  if (!isAllowedRecipient(deps.mode, phone, deps.allowlist)) return "not_in_allowlist";
  return null;
}

// ¿El WhatsApp de este seguimiento lo enviará el agente? Si es así, la tarea de
// HubSpot se crea sin recordatorio (el comercial no tiene que hacer nada). Ante
// la duda (dry_run, error al consultar las bajas) responde false: es mejor un
// recordatorio de más que un seguimiento olvidado.
export async function isAutomaticFollowup(
  channel: Pick<OutboundChannel, "tenant_id" | "followups_enabled"> | null,
  rawPhone: string | null,
  deps: PredictDeps
): Promise<boolean> {
  if (!channel?.followups_enabled || deps.mode === "off" || deps.mode === "dry_run") return false;
  try {
    return (await predictSkip(channel.tenant_id, rawPhone, deps)) === null;
  } catch (err) {
    console.error("[followups] no se pudo prever el envío automático:", safeError(err));
    return false;
  }
}

// Predicción con los datos guardados (sin llamar a HubSpot): el envío vuelve
// a validar todo con datos frescos.
export async function previewFollowups(
  rows: FollowupRow[],
  deps: PredictDeps
): Promise<FollowupPreview> {
  const out: FollowupPreview = { willSend: [], willSkip: [] };
  for (const row of rows) {
    const skip = await predictSkip(row.tenant_id, row.phone, deps);
    if (skip) out.willSkip.push({ row, reason: SKIP_LABELS[skip] });
    else out.willSend.push(row);
  }
  return out;
}

export function formatFollowupDigest(p: FollowupPreview, opts: { mode: OutboundMode; sendLabel: string; senderLabel: string }): string[] {
  if (p.willSend.length === 0 && p.willSkip.length === 0) return [];
  const label = (r: FollowupRow) => who(r.first_name, r.company);
  const lines: string[] = [];
  lines.push(`📲 *WhatsApp de seguimiento automáticos de hoy* (salen a las ${opts.sendLabel} desde el número de ${opts.senderLabel})`);
  if (opts.mode === "dry_run") lines.push("_Modo prueba: no se enviarán de verdad._");
  if (p.willSend.length > 0) {
    lines.push(`Saldrán (${p.willSend.length}):`);
    for (const r of p.willSend.slice(0, 15)) lines.push(`• ${label(r)}`);
    if (p.willSend.length > 15) lines.push(`…y ${p.willSend.length - 15} más`);
  }
  if (p.willSkip.length > 0) {
    lines.push(`Se saltarán (${p.willSkip.length}):`);
    for (const s of p.willSkip.slice(0, 10)) lines.push(`• ${label(s.row)} — ${s.reason}`);
    if (p.willSkip.length > 10) lines.push(`…y ${p.willSkip.length - 10} más`);
  }
  if (p.willSend.length > 0) lines.push('Si no quieres que salga alguno, dímelo ("no envíes el de …").');
  lines.push("");
  return lines;
}
