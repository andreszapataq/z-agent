import type { SurgeryRepo } from "../../lib/outbound/surgery";
import type { SurgeryRow } from "../../lib/outbound/types";

// Repositorio en memoria con las mismas transiciones que el de Supabase.
export function memorySurgeries(initial: SurgeryRow[] = []) {
  const db = new Map(initial.map((r) => [r.id, { ...r }]));
  const move = (id: string, from: SurgeryRow["status"][], patch: Partial<SurgeryRow>) => {
    const r = db.get(id);
    if (!r || !from.includes(r.status)) return false;
    Object.assign(r, patch);
    return true;
  };
  const repo: SurgeryRepo = {
    insert: async (row) => void db.set(row.id, { created_at: "2026-12-07T15:00:00Z", ...row }),
    get: async (t, id) => [...db.values()].find((r) => r.tenant_id === t && r.id === id) ?? null,
    listSince: async (t, since) => [...db.values()].filter((r) => r.tenant_id === t && r.created_at! >= since),
    markSent: async (id, wamid) => {
      db.get(id)!.wamid = wamid;
      move(id, ["sending"], { status: "sent" });
    },
    markFailed: async (id, error) => void move(id, ["sending", "sent", "replied", "question"], { status: "failed", error }),
    confirm: async (id, patch) => move(id, ["sending", "sent", "replied", "question", "failed"], { ...patch, status: "confirmed" }),
    markQuestion: async (id) => move(id, ["sending", "sent", "replied"], { status: "question" }),
    markReplied: async (t, phone, since) =>
      [...db.values()].filter((r) => r.tenant_id === t && r.phone === phone && r.created_at! >= since && move(r.id, ["sending", "sent"], { status: "replied" })),
    findByWamid: async (w) => [...db.values()].find((r) => r.wamid === w) ?? null,
    setHubspotError: async (id, error) => void (db.get(id)!.hubspot_error = error),
  };
  return { db, repo };
}
