import { normalizeForMatch, parsePhone } from "../crm/contact-rules";
import { digitsOnly } from "../authorized";
import type { TemplateBodyParam } from "../whatsapp";
import type { RecipientExclusions, TemplateParamSpec } from "./types";

// ============================================================
// Reglas de destinatario del canal de salida
// ============================================================

// Celular colombiano válido para WhatsApp: +57 y 10 dígitos que empiezan por 3.
const CO_MOBILE = /^\+573\d{9}$/;

// Devuelve el celular en formato +573XXXXXXXXX o null. Acepta el número tal
// como venga del CRM ("310 123 4567", "573101234567"…); un fijo o un número
// extranjero no sirven.
export function toWhatsAppMobile(raw: string | null | undefined): string | null {
  if (!raw || !String(raw).trim()) return null;
  try {
    const p = parsePhone(String(raw));
    return p.kind === "mobile" && CO_MOBILE.test(p.value) ? p.value : null;
  } catch {
    return null;
  }
}

// El primero de los candidatos que sea un celular válido (Móvil antes que
// Teléfono: hay contactos viejos con el celular en el campo de fijo).
export function pickWhatsAppMobile(...candidates: Array<string | null | undefined>): string | null {
  for (const c of candidates) {
    const m = toWhatsAppMobile(c);
    if (m) return m;
  }
  return null;
}

// "+573101234567" → "+57310***4567", para logs de mensajes que no son nuestros.
export function maskPhone(phone: string | null | undefined): string | null {
  const d = digitsOnly(phone);
  if (!d) return null;
  if (d.length < 8) return "***";
  return `+${d.slice(0, 5)}***${d.slice(-4)}`;
}

export type ExclusionTarget = { company?: string | null; jobtitle?: string | null; especialidad?: string | null };

// Motivo de exclusión o null. Compara sin tildes ni mayúsculas, por texto
// contenido: "companies" contra el nombre de la empresa; "keywords" contra
// cargo, especialidad y empresa.
export function exclusionReason(target: ExclusionTarget, rules: RecipientExclusions | null | undefined): string | null {
  const company = normalizeForMatch(target.company || "");
  const fields = [target.jobtitle, target.especialidad, target.company].map((f) => normalizeForMatch(f || ""));
  for (const c of rules?.companies || []) {
    const n = normalizeForMatch(c);
    if (n && company.includes(n)) return `empresa excluida (${c})`;
  }
  for (const k of rules?.keywords || []) {
    const n = normalizeForMatch(k);
    if (n && fields.some((f) => f.includes(n))) return `excluido por regla (${k})`;
  }
  return null;
}

// Valores disponibles para las variables de una plantilla.
export type TemplateVars = Partial<Record<
    "first_name" | "company" | "piece_title" | "sender_label" | "doctor" | "patient" | "material" | "institution" | "surgery_date",
    string | null
  >>;

// Arma los parámetros del cuerpo según la especificación guardada en la DB.
// Un valor vacío no se reemplaza por nada inventado: devuelve `missing` y el
// envío no sale (Meta rechaza variables vacías y un "Hola ," es peor).
export function buildTemplateParams(
  spec: TemplateParamSpec[] | null | undefined,
  vars: TemplateVars
): { ok: true; params: TemplateBodyParam[] } | { ok: false; missing: string } {
  const params: TemplateBodyParam[] = [];
  for (const item of spec || []) {
    const token = typeof item === "string" ? item : item?.value;
    const name = typeof item === "string" ? undefined : item?.name;
    const value = String((vars as Record<string, string | null | undefined>)[token] ?? "").trim();
    if (!value) return { ok: false, missing: token };
    params.push(name ? { text: value, name } : { text: value });
  }
  return { ok: true, params };
}

// Rellena {{token}} en un texto de vista previa.
export function renderPreview(text: string | null | undefined, vars: TemplateVars): string | null {
  if (!text) return null;
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => String((vars as Record<string, unknown>)[k] ?? `{{${k}}}`));
}

// Primer nombre "visible": "juan carlos" → "Juan".
export function firstNameOf(raw: string | null | undefined): string | null {
  const first = String(raw || "").trim().split(/\s+/)[0];
  if (!first) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

// ------------------------------------------------------------
// Errores de envío de Meta/Kapso en palabras para el comercial
// ------------------------------------------------------------

export type SendErrorInfo = { code?: string | number; title?: string; message?: string };

const META_REASONS: Record<string, string> = {
  "131026": "el número no tiene WhatsApp o no puede recibir el mensaje",
  "131047": "pasaron más de 24 h desde la última respuesta del contacto",
  "131049": "Meta limitó la entrega de este mensaje de marketing a ese contacto",
  "131050": "el contacto dejó de aceptar mensajes de marketing",
  "131042": "hay un problema de pago en la cuenta de WhatsApp",
  "131056": "se enviaron demasiados mensajes seguidos a ese contacto",
  "132000": "la cantidad de variables no coincide con la plantilla",
  "132001": "la plantilla no existe o no está aprobada en ese idioma",
  "132015": "la plantilla está pausada por baja calidad",
  "132016": "la plantilla está desactivada",
  marketing_preference_stopped: "el contacto dejó de aceptar mensajes de marketing",
};

export function describeSendError(e: SendErrorInfo | null | undefined): string {
  if (!e) return "error desconocido";
  const known = e.code !== undefined ? META_REASONS[String(e.code)] : undefined;
  if (known) return known;
  const text = e.message || e.title;
  return text ? `${text}${e.code !== undefined ? ` (código ${e.code})` : ""}` : `código ${e.code ?? "desconocido"}`;
}

// Qué hacer ante el fallo, si Meta da una regla clara. 131049 = límite de
// mensajes de marketing por persona (suma los de todas las empresas): Meta
// pide esperar 24 h, e insistir antes puede alargar el bloqueo.
export function retryAdvice(e: SendErrorInfo | null | undefined): string | null {
  return String(e?.code) === "131049"
    ? "Espera al menos 24 horas antes de volver a enviarla; mientras tanto, se le puede escribir a mano por WhatsApp."
    : null;
}

// ¿El error significa que el contacto se dio de baja del marketing?
export function isOptOutError(e: SendErrorInfo | null | undefined): boolean {
  return String(e?.code) === "131050" || String(e?.code) === "marketing_preference_stopped";
}

// Extrae { code, title, message } del cuerpo de error de la API: formato de
// Meta ({ error: { code, message } }) o de Kapso ({ error: "...", code: "..." }).
export function sendErrorFromResponse(data: unknown, fallbackMessage?: string): SendErrorInfo {
  const d = data as { error?: unknown; code?: unknown; message?: unknown } | null | undefined;
  if (d && typeof d.error === "object" && d.error) {
    const e = d.error as { code?: unknown; message?: unknown; title?: unknown; error_data?: { details?: unknown } };
    return {
      code: e.code as string | number | undefined,
      title: typeof e.title === "string" ? e.title : undefined,
      message: typeof e.error_data?.details === "string" ? e.error_data.details : typeof e.message === "string" ? e.message : undefined,
    };
  }
  if (d && typeof d.error === "string") {
    return { code: typeof d.code === "string" ? d.code : undefined, message: d.error };
  }
  return { message: fallbackMessage };
}
