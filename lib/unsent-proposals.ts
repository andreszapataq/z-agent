// Propuestas que el agente generó (activity_log `proposal_generated`) y que
// todavía no salieron por correo con la plantilla de propuesta de HubSpot
// (`proposal_email_synced`, que registra el cron check-deals). El resumen
// diario las recuerda: sin ese correo el trato no pasa a "propuesta" ni se
// crea la tarea de seguimiento.

export const UNSENT_LOOKBACK_DAYS = 14;
const MATCH_TOLERANCE_MS = 60 * 60_000;
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

type Details = Record<string, unknown>;
export type LogEvent = { created_at: string; details: Details | null };

export type UnsentProposal = {
  key: string;
  institution: string;
  contactName: string | null;
  since: string; // fecha Bogotá (YYYY-MM-DD) de la primera generación sin enviar
};

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function bogotaDateOf(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

// Una generación cuenta como enviada si después (con 1 h de tolerancia) se
// sincronizó un correo con la plantilla para el mismo contacto o negocio.
// Solo se consideran generaciones de días anteriores a `today` (el cron de las
// 7 a. m. detecta los correos enviados antes de esa hora) y con contacto o
// negocio: sin ninguno de los dos no hay con qué compararlas.
export function findUnsentProposals(generated: LogEvent[], synced: LogEvent[], today: string): UnsentProposal[] {
  const sends = synced.map((s) => ({
    at: new Date(s.created_at).getTime(),
    contact: str(s.details?.contact_id),
    deal: str(s.details?.deal_id),
  }));

  const byKey = new Map<string, UnsentProposal>();
  const ordered = [...generated].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const g of ordered) {
    const contact = str(g.details?.contact_id);
    const deal = str(g.details?.deal_id);
    if (!contact && !deal) continue;
    const day = bogotaDateOf(g.created_at);
    if (day >= today) continue;

    const at = new Date(g.created_at).getTime();
    const sent = sends.some(
      (s) => s.at >= at - MATCH_TOLERANCE_MS && ((contact && s.contact === contact) || (deal && s.deal === deal)),
    );
    const key = contact ? `c:${contact}` : `d:${deal}`;
    if (sent) {
      byKey.delete(key);
      continue;
    }
    const prev = byKey.get(key);
    byKey.set(key, {
      key,
      institution: str(g.details?.institution) || "Sin institución",
      contactName: str(g.details?.contactName),
      since: prev?.since ?? day,
    });
  }
  return Array.from(byKey.values()).sort((a, b) => a.since.localeCompare(b.since));
}

export function shortSpanishDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${d}-${MONTHS[m - 1]}`;
}

export function formatUnsentProposals(items: UnsentProposal[]): string[] {
  if (items.length === 0) return [];
  const lines = [`📄 *Propuestas generadas sin enviar* (${items.length})`];
  for (const p of items) {
    lines.push(`• ${p.institution}${p.contactName ? ` — ${p.contactName}` : ""} (desde el ${shortSpanishDate(p.since)})`);
  }
  lines.push("Envíalas desde HubSpot con la plantilla de propuesta: así el negocio pasa a propuesta y se crea el seguimiento.");
  lines.push("");
  return lines;
}
