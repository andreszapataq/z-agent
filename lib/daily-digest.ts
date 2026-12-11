import { createAdminClient } from "./supabase";
import { credsFromTenant, sendWhatsAppMessage } from "./whatsapp";
import { Tenant } from "./tenants";
import { digitsOnly, notificationRecipients } from "./authorized";
import { getCrmAdapter } from "./crm";
import { TaskItem } from "./crm/types";
import { safeError, type HttpErrorLike } from "./safe-error";
import { getAllowlist, getOutboundMode } from "./outbound/mode";
import { endOfBogotaDay, FOLLOWUP_SEND_LABEL, isNoSendDay, isStale } from "./outbound/schedule";
import { followupRepo, loadOutboundChannel, optOutRepo } from "./outbound/store";
import { formatFollowupDigest, previewFollowups, senderLabel } from "./outbound/followups";
import { findUnsentProposals, formatUnsentProposals, UNSENT_LOOKBACK_DAYS, type LogEvent } from "./unsent-proposals";

type DigestResult = {
  scanned: number;
  sent: number;
  skipped: number;
  errors: string[];
};

// Resumen diario de tareas pendientes por WhatsApp libre a quienes reciben los
// avisos del tenant (notificationRecipients: por defecto, solo el owner_number).
// Cubre vencidas + hoy + esta semana, todo en zona Bogotá.
export async function pollDailyDigests(): Promise<DigestResult> {
  const result: DigestResult = { scanned: 0, sent: 0, skipped: 0, errors: [] };
  const supabase = createAdminClient();

  const { data: tenants, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("status", "active")
    .eq("daily_digest_enabled", true)
    .not("whatsapp_phone_id", "is", null)
    .not("whatsapp_token", "is", null)
    .not("owner_number", "is", null);

  if (error) {
    result.errors.push(`supabase: ${error.message}`);
    return result;
  }
  if (!tenants) return result;

  result.scanned = tenants.length;

  for (const tenant of tenants as Tenant[]) {
    try {
      const status = await sendTenantDigest(tenant);
      if (status === "sent") result.sent++;
      else result.skipped++;
    } catch (err) {
      const e = err as HttpErrorLike;
      const detail = e?.response?.data
        ? JSON.stringify(e.response.data)
        : e?.message || String(e);
      console.error(`[daily-digest] tenant=${tenant.id}`, detail);
      result.errors.push(`${tenant.id}: ${detail}`);
    }
  }
  return result;
}

// A quiénes falta enviarles el resumen de hoy. Cada envío queda registrado con
// su destinatario: si a uno le falló, un reintento del cron no repite los demás.
// Una fila sin `to` es de antes de admitir varios: fue para el owner_number.
export function pendingDigestRecipients(
  recipients: string[],
  sentRows: Array<{ details: Record<string, unknown> | null }>,
  ownerNumber: string | null
): string[] {
  const sentTo = new Set(sentRows.map((r) => digitsOnly(String(r.details?.to || ownerNumber || ""))));
  return recipients.filter((n) => !sentTo.has(digitsOnly(n)));
}

async function sendTenantDigest(tenant: Tenant): Promise<"sent" | "skipped"> {
  const supabase = createAdminClient();

  // Anclamos las fechas a Bogotá. "Hoy" en zona del comercial, no UTC.
  const today = todayInBogota();
  // Ventana rodante: muestra lo de hoy + los próximos 7 días, sin importar
  // qué día de la semana sea. Es más predecible que "hasta el domingo" (que se
  // achicaba a 1-2 días el viernes y dejaba huecos al lunes siguiente).
  const horizon = daysAfter(today, 7);
  const lookback = daysBefore(today, 30);

  // Dedup: si ya mandamos el digest hoy para este tenant, no repetir aunque
  // el cron se haya re-ejecutado (Vercel cron puede reintentar en algunos casos).
  const { data: prior } = await supabase
    .from("activity_log")
    .select("details")
    .eq("tenant_id", tenant.id)
    .eq("action", "daily_digest_sent")
    .filter("details->>date", "eq", today);

  const pending = pendingDigestRecipients(notificationRecipients(tenant), prior || [], tenant.owner_number);
  if (pending.length === 0) return "skipped";

  const crm = getCrmAdapter(tenant);
  const tasks = await crm.listTasks({
    fromDate: lookback,
    toDate: horizon,
    includeCompleted: false,
  });

  // Seguimientos automáticos de hoy (canal de salida): se listan aparte y sus
  // tareas salen de "Hoy"/"Vencidas" para no repetirlas.
  const { lines: followupLines, taskIds: followupTaskIds } = await followupSection(tenant);
  const { lines: proposalLines, count: unsentProposals } = await unsentProposalsSection(tenant, today);

  const overdue: TaskItem[] = [];
  const todayTasks: TaskItem[] = [];
  const upcoming: TaskItem[] = [];
  for (const t of tasks) {
    if (followupTaskIds.has(t.id)) continue;
    if (t.dueDate < today) overdue.push(t);
    else if (t.dueDate === today) todayTasks.push(t);
    else if (t.dueDate <= horizon) upcoming.push(t);
  }

  // Si no hay nada que reportar, no molestamos al comercial.
  if (overdue.length === 0 && todayTasks.length === 0 && upcoming.length === 0 && followupLines.length === 0 && proposalLines.length === 0) {
    await supabase.from("activity_log").insert({
      tenant_id: tenant.id,
      action: "daily_digest_skipped",
      details: { date: today, reason: "no_pending_tasks" },
    });
    return "skipped";
  }

  const body = formatDigest({ overdue, today: todayTasks, upcoming, todayStr: today, followupLines, proposalLines });

  // Envíos independientes: si a uno no le llega, los demás sí lo reciben.
  let anySent = false;
  for (const to of pending) {
    let waError: string | undefined;
    try {
      const creds = credsFromTenant(tenant);
      if (!creds) throw new Error("Tenant sin credenciales de WhatsApp");
      await sendWhatsAppMessage(creds, to, body);
      anySent = true;
    } catch (err) {
      const waErr = err as HttpErrorLike;
      waError = waErr?.response?.data
        ? JSON.stringify(waErr.response.data)
        : waErr?.message || String(waErr);
      console.warn(`[daily-digest] WhatsApp falló (probable ventana cerrada): ${waError}`);
    }

    await supabase.from("activity_log").insert({
      tenant_id: tenant.id,
      action: waError ? "daily_digest_failed" : "daily_digest_sent",
      details: {
        date: today,
        to,
        overdue_count: overdue.length,
        today_count: todayTasks.length,
        upcoming_count: upcoming.length,
        unsent_proposals_count: unsentProposals,
        whatsapp_error: waError || null,
      },
    });
  }

  return anySent ? "sent" : "skipped";
}

// WhatsApp limita texto a 4096 chars. Truncamos por bucket y por título para
// que un día con 60+ tareas no nos haga rechazar el mensaje. La sección "Hoy"
// es la más importante → más slots; "Vencidas" y "Próximos días" muestran
// los primeros N ordenados y dejan un "y X más" al final.
const MAX_PER_BUCKET = { overdue: 12, today: 20, upcoming: 12 };
const MAX_TITLE_CHARS = 90;

// Sección de seguimientos automáticos (WhatsApp desde el número del
// comercial) que saldrán hoy y los que se saltarán. Vacía si el tenant no
// tiene el flujo activo, si el modo es off o si es domingo o festivo. Si algo falla,
// el resumen sale igual sin la sección.
async function followupSection(tenant: Tenant): Promise<{ lines: string[]; taskIds: Set<string> }> {
  const empty = { lines: [], taskIds: new Set<string>() };
  try {
    const mode = getOutboundMode();
    if (mode === "off" || isNoSendDay()) return empty;
    const channel = await loadOutboundChannel(tenant.id);
    if (!channel?.followups_enabled) return empty;
    const rows = (await followupRepo.listScheduled(tenant.id, endOfBogotaDay())).filter((r) => !isStale(r.due_at));
    if (rows.length === 0) return empty;
    const preview = await previewFollowups(rows, { mode, allowlist: getAllowlist(), optOuts: optOutRepo });
    return {
      lines: formatFollowupDigest(preview, { mode, sendLabel: FOLLOWUP_SEND_LABEL, senderLabel: senderLabel(channel) }),
      taskIds: new Set(rows.map((r) => r.hubspot_task_id)),
    };
  } catch (err) {
    console.error(`[daily-digest] sección de seguimientos (tenant=${tenant.id})`, safeError(err));
    return empty;
  }
}

// Propuestas que el agente generó y que no han salido con la plantilla de
// HubSpot (ver lib/unsent-proposals.ts). Si algo falla, el resumen sale sin la sección.
async function unsentProposalsSection(tenant: Tenant, today: string): Promise<{ lines: string[]; count: number }> {
  const empty = { lines: [], count: 0 };
  try {
    const supabase = createAdminClient();
    const since = new Date(`${daysBefore(today, UNSENT_LOOKBACK_DAYS)}T00:00:00-05:00`).toISOString();
    const load = async (action: string) => {
      const { data, error } = await supabase
        .from("activity_log")
        .select("created_at, details")
        .eq("tenant_id", tenant.id)
        .eq("action", action)
        .gte("created_at", since)
        .limit(500);
      if (error) throw error;
      return (data || []) as LogEvent[];
    };
    const generated = await load("proposal_generated");
    if (generated.length === 0) return empty;
    const synced = await load("proposal_email_synced");
    const unsent = findUnsentProposals(generated, synced, today);
    return { lines: formatUnsentProposals(unsent), count: unsent.length };
  } catch (err) {
    console.error(`[daily-digest] sección de propuestas sin enviar (tenant=${tenant.id})`, safeError(err));
    return empty;
  }
}

export function formatDigest(input: {
  overdue: TaskItem[];
  today: TaskItem[];
  upcoming: TaskItem[];
  todayStr: string;
  followupLines: string[];
  proposalLines?: string[];
}): string {
  const lines: string[] = [];
  const total = totalCount(input);
  lines.push(total > 0 ? `☀️ *Tu día arranca con ${total} tareas pendientes*` : "☀️ *Buenos días*");
  lines.push("");
  lines.push(...input.followupLines);
  lines.push(...(input.proposalLines ?? []));

  appendBucket(lines, "⚠️ *Vencidas*", input.overdue, MAX_PER_BUCKET.overdue, { showDate: true });
  appendBucket(lines, "📌 *Hoy*", input.today, MAX_PER_BUCKET.today, { showDate: false });
  appendBucket(lines, "📅 *Próximos días*", input.upcoming, MAX_PER_BUCKET.upcoming, { showDate: true });

  if (total > 0) {
    lines.push("Cuando completes alguna, dime aquí ('ya llamé a Juan', 'mandé la cotización a X') y la marco en el CRM.");
  }

  return lines.join("\n").trim();
}

function appendBucket(
  lines: string[],
  header: string,
  tasks: TaskItem[],
  max: number,
  opts: { showDate: boolean }
) {
  if (tasks.length === 0) return;
  lines.push(`${header} (${tasks.length})`);
  const visible = tasks.slice(0, max);
  for (const t of visible) lines.push(formatLine(t, opts));
  const hidden = tasks.length - visible.length;
  if (hidden > 0) lines.push(`…y ${hidden} más (revísalas en HubSpot)`);
  lines.push("");
}

function formatLine(t: TaskItem, opts: { showDate: boolean }): string {
  const title = t.title.length > MAX_TITLE_CHARS
    ? `${t.title.slice(0, MAX_TITLE_CHARS - 1)}…`
    : t.title;
  const parts: string[] = [`• ${title}`];
  if (opts.showDate) {
    parts.push(`— ${t.dueDate}${t.dueTime ? ` ${t.dueTime}` : ""}`);
  } else if (t.dueTime) {
    parts.push(`— ${t.dueTime}`);
  }
  const ctx = t.dealName || t.companyName || t.contactName;
  if (ctx) parts.push(`(${ctx})`);
  return parts.join(" ");
}

function totalCount(input: { overdue: TaskItem[]; today: TaskItem[]; upcoming: TaskItem[] }): number {
  return input.overdue.length + input.today.length + input.upcoming.length;
}

function todayInBogota(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

function daysBefore(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00-05:00`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

function daysAfter(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00-05:00`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}
