import { createAdminClient } from "../supabase";
import { digitsOnly } from "../authorized";
import { safeError } from "../safe-error";
import type { FollowupRepo, OptOutRepo, OutboundRepo } from "./followups";
import type { PieceRepo, VisitHistoryRepo } from "./virtual-visit";
import type { SurgeryRepo } from "./surgery";
import { decideMarketingPreference, type OutboundMessageRepo } from "./webhook-events";
import type {
  ContentPiece,
  FollowupRow,
  OptOutSource,
  OutboundChannel,
  OutboundMessageRow,
  RecipientExclusions,
  SurgeryRow,
  TemplateParamSpec,
} from "./types";

// ============================================================
// Persistencia del canal de salida (Supabase, service_role)
// ============================================================

function asParams(v: unknown, fallback: TemplateParamSpec[]): TemplateParamSpec[] {
  return Array.isArray(v) ? (v as TemplateParamSpec[]) : fallback;
}

export function normalizeChannel(row: Record<string, unknown>): OutboundChannel {
  const ex = (row.recipient_exclusions || {}) as RecipientExclusions;
  return {
    tenant_id: String(row.tenant_id),
    provider: "kapso",
    api_key: (row.api_key as string) || null,
    phone_number_id: (row.phone_number_id as string) || null,
    display_phone: (row.display_phone as string) || null,
    sender_label: (row.sender_label as string) || null,
    webhook_secret: (row.webhook_secret as string) || null,
    followup_template_name: (row.followup_template_name as string) || null,
    followup_template_lang: (row.followup_template_lang as string) || "es",
    followup_template_params: asParams(row.followup_template_params, ["first_name", "company"]),
    opt_out_button_index: typeof row.opt_out_button_index === "number" ? row.opt_out_button_index : null,
    followups_enabled: row.followups_enabled === true,
    virtual_visits_enabled: row.virtual_visits_enabled === true,
    surgeries_enabled: row.surgeries_enabled === true,
    surgery_template_name: (row.surgery_template_name as string) || null,
    surgery_template_lang: (row.surgery_template_lang as string) || "es",
    surgery_template_params: asParams(row.surgery_template_params, ["doctor", "patient", "material"]),
    surgery_image_url: (row.surgery_image_url as string) || null,
    recipient_exclusions: {
      companies: Array.isArray(ex.companies) ? ex.companies.map(String) : [],
      keywords: Array.isArray(ex.keywords) ? ex.keywords.map(String) : [],
    },
    created_at: row.created_at as string | undefined,
    updated_at: row.updated_at as string | undefined,
  };
}

// Canal del tenant, o null (sin fila, o error de Supabase: fail-open, el
// agente sigue funcionando sin las herramientas del canal).
export async function loadOutboundChannel(tenantId: string): Promise<OutboundChannel | null> {
  try {
    const { data, error } = await createAdminClient()
      .from("tenant_outbound_channels")
      .select("*")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (error || !data) return null;
    return normalizeChannel(data);
  } catch (e) {
    console.error("[outbound] no se pudo leer el canal", safeError(e));
    return null;
  }
}

export async function loadChannelByPhoneId(phoneNumberId: string): Promise<OutboundChannel | null> {
  const { data, error } = await createAdminClient()
    .from("tenant_outbound_channels")
    .select("*")
    .eq("phone_number_id", phoneNumberId)
    .maybeSingle();
  if (error || !data) return null;
  return normalizeChannel(data);
}

// ¿Este phone_number_id es de un canal de salida (o del sandbox)? El webhook
// del agente lo usa para ignorar cualquier evento de esos números.
export async function isOutboundPhoneNumberId(phoneNumberId: string): Promise<boolean> {
  if (!phoneNumberId) return false;
  if (phoneNumberId === process.env.WA_OUTBOUND_SANDBOX_PHONE_ID?.trim()) return true;
  try {
    const { data } = await createAdminClient()
      .from("tenant_outbound_channels")
      .select("tenant_id")
      .eq("phone_number_id", phoneNumberId)
      .limit(1);
    return (data || []).length > 0;
  } catch (e) {
    console.error("[outbound] no se pudo verificar el número", safeError(e));
    return false;
  }
}

export async function listFollowupChannels(): Promise<OutboundChannel[]> {
  const { data, error } = await createAdminClient()
    .from("tenant_outbound_channels")
    .select("*")
    .eq("followups_enabled", true);
  if (error) throw error;
  return (data || []).map(normalizeChannel);
}

export async function logActivity(tenantId: string | null, action: string, details: Record<string, unknown>): Promise<void> {
  try {
    await createAdminClient().from("activity_log").insert({ tenant_id: tenantId, action, details });
  } catch (e) {
    console.error("[activity_log error]", safeError(e));
  }
}

export const followupRepo: FollowupRepo & { insert(row: Omit<FollowupRow, "id" | "status">): Promise<boolean> } = {
  async listDue(tenantId, untilIso, limit) {
    const { data, error } = await createAdminClient()
      .from("wa_followups")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("status", "scheduled")
      .lte("due_at", untilIso)
      .order("due_at", { ascending: true })
      .limit(limit);
    if (error) throw error;
    return (data || []) as FollowupRow[];
  },
  async claim(id, attempts) {
    const { data, error } = await createAdminClient()
      .from("wa_followups")
      .update({ status: "sending", attempts })
      .eq("id", id)
      .eq("status", "scheduled")
      .select("id");
    if (error) throw error;
    return (data || []).length === 1;
  },
  async update(id, patch) {
    const { error } = await createAdminClient().from("wa_followups").update(patch).eq("id", id);
    if (error) throw error;
  },
  async listScheduled(tenantId, untilIso) {
    const { data, error } = await createAdminClient()
      .from("wa_followups")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("status", "scheduled")
      .lte("due_at", untilIso)
      .order("due_at", { ascending: true })
      .limit(100);
    if (error) throw error;
    return (data || []) as FollowupRow[];
  },
  async cancel(tenantId, id) {
    const { data, error } = await createAdminClient()
      .from("wa_followups")
      .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
      .eq("tenant_id", tenantId)
      .eq("id", id)
      .eq("status", "scheduled")
      .select("*");
    if (error) throw error;
    return ((data || [])[0] as FollowupRow) || null;
  },
  async findByWamid(wamid) {
    const { data, error } = await createAdminClient().from("wa_followups").select("*").eq("wamid", wamid).maybeSingle();
    if (error) throw error;
    return (data as FollowupRow) || null;
  },
  // Inserta la fila de una tarea nueva; si ya existe (misma tarea) no hace nada.
  async insert(row) {
    const { data, error } = await createAdminClient()
      .from("wa_followups")
      .upsert({ ...row, status: "scheduled" }, { onConflict: "tenant_id,hubspot_task_id", ignoreDuplicates: true })
      .select("id");
    if (error) throw error;
    return (data || []).length > 0;
  },
};

type OptOutRow = { id: string; source: OptOutSource; active: boolean; sequence: number | null };

async function findOptOut(tenantId: string, phone: string): Promise<OptOutRow | null> {
  const { data, error } = await createAdminClient()
    .from("wa_opt_outs")
    .select("id, source, active, sequence")
    .eq("tenant_id", tenantId)
    .eq("phone", phone)
    .maybeSingle();
  if (error) throw error;
  return (data as OptOutRow) || null;
}

export const optOutRepo: OptOutRepo & {
  applyMarketingPreference(
    tenantId: string,
    phone: string,
    status: "stopped" | "resumed",
    sequence: number | null
  ): Promise<{ applied: boolean; newOptOut: boolean }>;
} = {
  async isOptedOut(tenantId, phone) {
    const row = await findOptOut(tenantId, digitsOnly(phone));
    return Boolean(row?.active);
  },
  async add(tenantId, phone, source, sequence = null) {
    const p = digitsOnly(phone);
    if (!p) return false;
    const existing = await findOptOut(tenantId, p);
    const db = createAdminClient().from("wa_opt_outs");
    if (existing) {
      if (existing.active) return false;
      const { error } = await db.update({ active: true, source, sequence }).eq("id", existing.id);
      if (error) throw error;
      return true;
    }
    const { error } = await db.insert({ tenant_id: tenantId, phone: p, source, sequence, active: true });
    // 23505 = otro proceso la insertó a la vez: ya está de baja.
    if (error && error.code !== "23505") throw error;
    return !error;
  },
  async applyMarketingPreference(tenantId, phone, status, sequence) {
    const p = digitsOnly(phone);
    if (!p) return { applied: false, newOptOut: false };
    const existing = await findOptOut(tenantId, p);
    const next = decideMarketingPreference(existing, status, sequence);
    if (!next) return { applied: false, newOptOut: false };
    const db = createAdminClient().from("wa_opt_outs");
    const { error } = existing
      ? await db.update(next).eq("id", existing.id)
      : await db.insert({ tenant_id: tenantId, phone: p, ...next });
    if (error && error.code !== "23505") throw error;
    return { applied: true, newOptOut: next.active && !existing?.active && !error };
  },
};

export const outboundMessageRepo: OutboundRepo & OutboundMessageRepo & VisitHistoryRepo = {
  async insert(row: OutboundMessageRow) {
    const { error } = await createAdminClient().from("wa_outbound_messages").insert(row);
    if (error) throw error;
  },
  async lastVisitByPhone(tenantId, pieceSlug, phones, sinceIso) {
    const { data, error } = await createAdminClient()
      .from("wa_outbound_messages")
      .select("phone, created_at")
      .eq("tenant_id", tenantId)
      .eq("kind", "virtual_visit")
      .eq("mode", "live")
      .eq("piece_slug", pieceSlug)
      .neq("status", "failed")
      .in("phone", phones)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false });
    if (error) throw error;
    const out = new Map<string, string>();
    for (const r of (data || []) as Array<{ phone: string; created_at: string }>) if (!out.has(r.phone)) out.set(r.phone, r.created_at);
    return out;
  },
  async findByWamid(wamid) {
    const { data, error } = await createAdminClient().from("wa_outbound_messages").select("*").eq("wamid", wamid).maybeSingle();
    if (error) throw error;
    return (data as OutboundMessageRow & { id: string }) || null;
  },
  async findLatestByPhone(tenantId, phone) {
    const { data, error } = await createAdminClient()
      .from("wa_outbound_messages")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("phone", `+${digitsOnly(phone)}`)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return (data as OutboundMessageRow & { id: string }) || null;
  },
  async update(id, patch) {
    const { error } = await createAdminClient().from("wa_outbound_messages").update(patch).eq("id", id);
    if (error) throw error;
  },
};

const surgeryTable = () => createAdminClient().from("wa_surgery_confirmations");

export const surgeryRepo: SurgeryRepo = {
  async insert(row) {
    const { error } = await surgeryTable().insert(row);
    if (error) throw error;
  },
  async get(tenantId, id) {
    const { data, error } = await surgeryTable().select("*").eq("tenant_id", tenantId).eq("id", id).maybeSingle();
    if (error) throw error;
    return (data as SurgeryRow) || null;
  },
  async listSince(tenantId, sinceIso) {
    const { data, error } = await surgeryTable()
      .select("*")
      .eq("tenant_id", tenantId)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    return (data || []) as SurgeryRow[];
  },
  async markSent(id, wamid) {
    const saved = await surgeryTable().update({ wamid }).eq("id", id);
    if (saved.error) throw saved.error;
    const { error } = await surgeryTable().update({ status: "sent" }).eq("id", id).eq("status", "sending");
    if (error) throw error;
  },
  async markFailed(id, message) {
    const { error } = await surgeryTable().update({ status: "failed", error: message }).eq("id", id).neq("status", "confirmed");
    if (error) throw error;
  },
  async confirm(id, patch) {
    const { data, error } = await surgeryTable()
      .update({ ...patch, status: "confirmed" })
      .eq("id", id)
      .neq("status", "confirmed")
      .select("id");
    if (error) throw error;
    return (data || []).length === 1;
  },
  async markQuestion(id) {
    const { data, error } = await surgeryTable()
      .update({ status: "question" })
      .eq("id", id)
      .in("status", ["sending", "sent", "replied"])
      .select("id");
    if (error) throw error;
    return (data || []).length === 1;
  },
  async markReplied(tenantId, phone, sinceIso) {
    const { data, error } = await surgeryTable()
      .update({ status: "replied" })
      .eq("tenant_id", tenantId)
      .eq("phone", phone)
      .in("status", ["sending", "sent"])
      .gte("created_at", sinceIso)
      .select("*");
    if (error) throw error;
    return (data || []) as SurgeryRow[];
  },
  async findByWamid(wamid) {
    const { data, error } = await surgeryTable().select("*").eq("wamid", wamid).maybeSingle();
    if (error) throw error;
    return (data as SurgeryRow) || null;
  },
  async setHubspotError(id, message) {
    const { error } = await surgeryTable().update({ hubspot_error: message }).eq("id", id);
    if (error) throw error;
  },
};

function normalizePiece(row: Record<string, unknown>): ContentPiece {
  return {
    ...(row as unknown as ContentPiece),
    especialidades: Array.isArray(row.especialidades) ? (row.especialidades as string[]) : [],
    template_params: asParams(row.template_params, ["first_name"]),
    template_lang: (row.template_lang as string) || "es",
  };
}

export const pieceRepo: PieceRepo & { listAll(tenantId: string): Promise<ContentPiece[]> } = {
  async listActive(tenantId) {
    const { data, error } = await createAdminClient()
      .from("wa_content_pieces")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("active", true)
      .order("title");
    if (error) throw error;
    return (data || []).map(normalizePiece);
  },
  async listAll(tenantId) {
    const { data, error } = await createAdminClient()
      .from("wa_content_pieces")
      .select("*")
      .eq("tenant_id", tenantId)
      .order("title");
    if (error) throw error;
    return (data || []).map(normalizePiece);
  },
  async getBySlug(tenantId, slug) {
    const { data, error } = await createAdminClient()
      .from("wa_content_pieces")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("slug", slug)
      .maybeSingle();
    if (error) throw error;
    return data ? normalizePiece(data) : null;
  },
};
