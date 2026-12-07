import axios from "axios";
import { toSafeError, type HttpErrorLike } from "../safe-error";

// ============================================================
// HubSpot para el canal de salida: llamadas ESTRICTAS
// ============================================================
// HubSpotAdapter (lib/crm/hubspot.ts) atrapa el 403 de tareas y notas y
// devuelve un "listo" para que la conversación siga. Aquí eso sería grave:
// el seguimiento automático marcaría como cerrada una tarea que sigue abierta.
// Este cliente nunca simula éxito: un 403 lanza HubSpotScopeError con los
// permisos que faltan y cualquier otro error se relanza sin cabeceras.

type HttpResponse<T = unknown> = { data: T };
export type HttpLike = {
  get<T = unknown>(url: string, config?: { params?: Record<string, unknown> }): Promise<HttpResponse<T>>;
  post<T = unknown>(url: string, body: unknown): Promise<HttpResponse<T>>;
  patch<T = unknown>(url: string, body: unknown): Promise<HttpResponse<T>>;
};

export function hubspotHttp(token: string): HttpLike {
  return axios.create({ baseURL: "https://api.hubapi.com", headers: { Authorization: `Bearer ${token}` } });
}

export class HubSpotScopeError extends Error {
  missingScopes: string[];
  constructor(missingScopes: string[], message?: string) {
    super(
      `HubSpot respondió 403${missingScopes.length ? ` (faltan permisos: ${missingScopes.join(", ")})` : ""}${message ? `: ${message}` : ""}`
    );
    this.name = "HubSpotScopeError";
    this.missingScopes = missingScopes;
  }
}

// Saca los permisos que faltan del cuerpo de un 403 de HubSpot. Viene en
// errors[].context (requiredGranularScopes / missingScopes), en context, o
// solo en el texto ("{missingScopes=[a, b]}").
export function missingScopesFrom(data: unknown): string[] {
  const out = new Set<string>();
  const d = data as {
    message?: string;
    context?: Record<string, unknown>;
    errors?: Array<{ message?: string; context?: Record<string, unknown> }>;
  } | null;
  const collect = (ctx?: Record<string, unknown>) => {
    for (const key of ["missingScopes", "requiredGranularScopes", "requiredScopes"]) {
      const v = ctx?.[key];
      if (Array.isArray(v)) v.forEach((s) => out.add(String(s)));
    }
  };
  collect(d?.context);
  for (const e of d?.errors || []) collect(e.context);
  const text = [d?.message, ...(d?.errors || []).map((e) => e.message)].join(" ");
  const m = text.match(/missingScopes=\[([^\]]*)\]/);
  if (m) m[1].split(",").map((s) => s.trim()).filter(Boolean).forEach((s) => out.add(s));
  return Array.from(out);
}

function rethrow(err: unknown): never {
  const e = err as HttpErrorLike;
  if (e?.response?.status === 403) {
    throw new HubSpotScopeError(missingScopesFrom(e.response.data), e.response.data?.message);
  }
  throw toSafeError(err);
}

function is404(err: unknown): boolean {
  return (err as HttpErrorLike)?.response?.status === 404;
}

export type HubSpotTask = { id: string; status: string; subject?: string; dueTs?: number; ownerId?: string };

export type HubSpotContactInfo = {
  id: string;
  firstName?: string;
  lastName?: string;
  mobile?: string;
  phone?: string;
  jobtitle?: string;
  especialidad?: string;
  company?: string;
  companyId?: string;
};

type Obj = { id: string; properties?: Record<string, string | null | undefined> };
type Results<T> = { results?: T[]; paging?: { next?: { after?: string } } };

const CONTACT_PROPS = ["firstname", "lastname", "mobilephone", "phone", "jobtitle", "especialidad", "company", "associatedcompanyid"];

function toTs(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const s = String(raw);
  const n = /^\d+$/.test(s) ? Number(s) : new Date(s).getTime();
  return Number.isFinite(n) ? n : undefined;
}

export class HubSpotOutboundClient {
  constructor(private http: HttpLike) {}

  static fromToken(token: string): HubSpotOutboundClient {
    return new HubSpotOutboundClient(hubspotHttp(token));
  }

  // La tarea, o null si no existe (404, borrada o archivada).
  async getTask(taskId: string): Promise<HubSpotTask | null> {
    try {
      const res = await this.http.get<Obj>(`/crm/v3/objects/tasks/${encodeURIComponent(taskId)}`, {
        params: { properties: "hs_task_status,hs_task_subject,hs_timestamp,hubspot_owner_id" },
      });
      const p = res.data?.properties || {};
      return {
        id: String(res.data?.id ?? taskId),
        status: String(p.hs_task_status || "NOT_STARTED"),
        subject: p.hs_task_subject || undefined,
        dueTs: toTs(p.hs_timestamp),
        ownerId: p.hubspot_owner_id || undefined,
      };
    } catch (err) {
      if (is404(err)) return null;
      rethrow(err);
    }
  }

  // PATCH de hs_task_status (COMPLETED, NOT_STARTED, o el estado original al
  // restaurar en el script de verificación). Sin éxito simulado: 403 →
  // HubSpotScopeError.
  async setTaskStatus(taskId: string, status: "COMPLETED" | "NOT_STARTED" | (string & {})): Promise<void> {
    try {
      await this.http.patch(`/crm/v3/objects/tasks/${encodeURIComponent(taskId)}`, {
        properties: { hs_task_status: status },
      });
    } catch (err) {
      rethrow(err);
    }
  }

  // Nota en el contacto y/o el negocio. Devuelve el id de la nota.
  async createNote(input: { contactId?: string | null; dealId?: string | null; body: string }): Promise<string> {
    const associations: unknown[] = [];
    // note↔contact = 202, note↔deal = 214 (HUBSPOT_DEFINED)
    if (input.contactId) {
      associations.push({ to: { id: input.contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] });
    }
    if (input.dealId) {
      associations.push({ to: { id: input.dealId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 214 }] });
    }
    if (associations.length === 0) throw new Error("La nota necesita un contacto o un negocio");
    try {
      const res = await this.http.post<{ id?: string }>("/crm/v3/objects/notes", {
        properties: { hs_note_body: input.body, hs_timestamp: Date.now() },
        associations,
      });
      return String(res.data?.id ?? "");
    } catch (err) {
      rethrow(err);
    }
  }

  // Contactos por id (máx. 100), con el nombre de su empresa principal.
  async getContacts(ids: string[]): Promise<HubSpotContactInfo[]> {
    const unique = Array.from(new Set(ids.map(String).filter(Boolean))).slice(0, 100);
    if (unique.length === 0) return [];
    let raw: Obj[];
    try {
      const res = await this.http.post<Results<Obj>>("/crm/v3/objects/contacts/batch/read", {
        properties: CONTACT_PROPS,
        inputs: unique.map((id) => ({ id })),
      });
      raw = res.data?.results || [];
    } catch (err) {
      rethrow(err);
    }
    const companyIds = Array.from(new Set(raw.map((c) => c.properties?.associatedcompanyid).filter(Boolean))) as string[];
    const companyNames = new Map<string, string>();
    if (companyIds.length > 0) {
      try {
        const res = await this.http.post<Results<Obj>>("/crm/v3/objects/companies/batch/read", {
          properties: ["name"],
          inputs: companyIds.map((id) => ({ id })),
        });
        for (const c of res.data?.results || []) if (c.properties?.name) companyNames.set(c.id, c.properties.name);
      } catch {
        // sin el nombre del objeto Empresa caemos al texto `company` del contacto
      }
    }
    const byId = new Map(raw.map((c) => [String(c.id), c]));
    return unique
      .map((id) => byId.get(id))
      .filter((c): c is Obj => Boolean(c))
      .map((c) => {
        const p = c.properties || {};
        const companyId = p.associatedcompanyid || undefined;
        return {
          id: String(c.id),
          firstName: p.firstname || undefined,
          lastName: p.lastname || undefined,
          mobile: p.mobilephone || undefined,
          phone: p.phone || undefined,
          jobtitle: p.jobtitle || undefined,
          especialidad: p.especialidad || undefined,
          company: (companyId && companyNames.get(companyId)) || p.company || undefined,
          companyId,
        };
      });
  }

  async getContact(id: string): Promise<HubSpotContactInfo | null> {
    const [c] = await this.getContacts([id]);
    return c || null;
  }

  // Tareas NOT_STARTED del owner, con vencimiento desde `fromTs`, cuyo asunto
  // empieza por `subjectPrefix` (para el backfill de seguimientos).
  async searchOpenTasksBySubject(input: { ownerId?: string | null; fromTs: number; subjectPrefix: string; max?: number }): Promise<HubSpotTask[]> {
    const filters: Array<Record<string, string>> = [
      { propertyName: "hs_task_status", operator: "EQ", value: "NOT_STARTED" },
      { propertyName: "hs_timestamp", operator: "GTE", value: String(input.fromTs) },
    ];
    if (input.ownerId) filters.push({ propertyName: "hubspot_owner_id", operator: "EQ", value: input.ownerId });
    const out: HubSpotTask[] = [];
    let after: string | undefined;
    const max = input.max ?? 500;
    do {
      let res: HttpResponse<Results<Obj>>;
      try {
        res = await this.http.post<Results<Obj>>("/crm/v3/objects/tasks/search", {
          filterGroups: [{ filters }],
          properties: ["hs_task_subject", "hs_timestamp", "hs_task_status", "hubspot_owner_id"],
          sorts: [{ propertyName: "hs_timestamp", direction: "ASCENDING" }],
          limit: 100,
          ...(after ? { after } : {}),
        });
      } catch (err) {
        rethrow(err);
      }
      for (const t of res.data?.results || []) {
        const p = t.properties || {};
        const subject = p.hs_task_subject || "";
        if (!subject.startsWith(input.subjectPrefix)) continue;
        out.push({ id: String(t.id), status: String(p.hs_task_status || ""), subject, dueTs: toTs(p.hs_timestamp), ownerId: p.hubspot_owner_id || undefined });
      }
      after = res.data?.paging?.next?.after;
    } while (after && out.length < max);
    return out.slice(0, max);
  }

  // Primer contacto y primer negocio asociados a una tarea.
  async getTaskAssociations(taskId: string): Promise<{ contactId?: string; dealId?: string }> {
    const first = async (type: string): Promise<string | undefined> => {
      try {
        const res = await this.http.get<Results<{ id?: string; toObjectId?: string | number }>>(
          `/crm/v4/objects/tasks/${encodeURIComponent(taskId)}/associations/${type}`
        );
        const r = res.data?.results?.[0];
        const id = r?.toObjectId ?? r?.id;
        return id != null ? String(id) : undefined;
      } catch (err) {
        if (is404(err)) return undefined;
        rethrow(err);
      }
    };
    const [contactId, dealId] = await Promise.all([first("contacts"), first("deals")]);
    return { contactId, dealId };
  }
}
