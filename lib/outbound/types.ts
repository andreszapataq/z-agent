// ============================================================
// Canal de salida de WhatsApp: tipos compartidos
// ============================================================
// El canal de salida es el WhatsApp del comercial (coexistencia en Kapso),
// distinto del número del agente. Solo envía plantillas a médicos/contactos;
// nada de lo que entra por él llega al agente. Ver CLAUDE.md → "Dos números".

// Variable de plantilla: un token, o {name, value} para parámetros con nombre.
export type TemplateParamSpec = string | { name: string; value: string };

export type RecipientExclusions = { companies?: string[]; keywords?: string[] };

export type OutboundChannel = {
  tenant_id: string;
  provider: "kapso";
  api_key: string | null;
  phone_number_id: string | null;
  display_phone: string | null;
  sender_label: string | null;
  webhook_secret: string | null;
  followup_template_name: string | null;
  followup_template_lang: string;
  followup_template_params: TemplateParamSpec[];
  opt_out_button_index: number | null;
  followups_enabled: boolean;
  virtual_visits_enabled: boolean;
  surgeries_enabled: boolean;
  surgery_template_name: string | null;
  surgery_template_lang: string;
  surgery_template_params: TemplateParamSpec[];
  surgery_image_url: string | null;
  recipient_exclusions: RecipientExclusions;
  created_at?: string;
  updated_at?: string;
};

export type FollowupStatus = "scheduled" | "sending" | "sent" | "skipped" | "failed" | "cancelled";

export type FollowupRow = {
  id: string;
  tenant_id: string;
  hubspot_task_id: string;
  contact_id: string | null;
  deal_id: string | null;
  phone: string | null;
  first_name: string | null;
  company: string | null;
  due_at: string;
  status: FollowupStatus;
  skip_reason?: string | null;
  wamid?: string | null;
  error?: string | null;
  hubspot_error?: string | null;
  attempts?: number;
  source?: "cron" | "backfill";
  sent_at?: string | null;
  cancelled_at?: string | null;
};

export type OutboundKind = "followup" | "virtual_visit" | "surgery";

export type OutboundMessageStatus = "accepted" | "delivered" | "read" | "failed";

export type OutboundMessageRow = {
  id?: string;
  tenant_id: string;
  kind: OutboundKind;
  followup_id?: string | null;
  contact_id?: string | null;
  deal_id?: string | null;
  recipient_name?: string | null;
  phone: string;
  template_name?: string | null;
  piece_slug?: string | null;
  piece_title?: string | null;
  mode: "sandbox" | "live";
  wamid: string;
  status: OutboundMessageStatus;
  error?: unknown;
  requested_by?: string | null;
  failure_notified_at?: string | null;
};

export type ContentPiece = {
  id: string;
  tenant_id: string;
  slug: string;
  title: string;
  product: string | null;
  especialidades: string[];
  image_url: string;
  template_name: string;
  template_lang: string;
  template_params: TemplateParamSpec[];
  body_preview: string | null;
  active: boolean;
};

export type OptOutSource = "button" | "marketing_preference" | "api_error" | "manual";

// Payload que Z-Agent le pone al botón de baja de las plantillas para
// reconocer la respuesta en el webhook sin depender del texto del botón.
export const OPT_OUT_PAYLOAD = "ZAGENT_OPT_OUT";

// ------------------------------------------------------------
// Confirmación de cirugías (ver surgery.ts)
// ------------------------------------------------------------

export type SurgeryStatus = "sending" | "sent" | "replied" | "question" | "confirmed" | "failed";

export type SurgeryRow = {
  id: string;
  tenant_id: string;
  contact_id: string;
  doctor_name: string;
  phone: string;
  patient_name: string;
  material: string;
  institution?: string | null;
  surgery_date?: string | null;
  status: SurgeryStatus;
  mode: "sandbox" | "live";
  template_name?: string | null;
  wamid?: string | null;
  error?: string | null;
  response_source?: "button" | "manual" | null;
  response_wamid?: string | null;
  responded_at?: string | null;
  confirmed_by?: string | null;
  hubspot_error?: string | null;
  requested_by?: string | null;
  created_at?: string;
};

// Posición fija de los dos botones en la plantilla.
export const SURGERY_BUTTONS = { confirm: 0, question: 1 } as const;
export type SurgeryAnswer = keyof typeof SURGERY_BUTTONS;

// El payload lleva el id de la cirugía: el toque del médico queda ligado a ESA
// cirugía aunque tenga varias pendientes.
const SURGERY_PREFIX: Record<SurgeryAnswer, string> = { confirm: "ZAGENT_SX_OK:", question: "ZAGENT_SX_ASK:" };

export function surgeryPayload(answer: SurgeryAnswer, id: string): string {
  return `${SURGERY_PREFIX[answer]}${id}`;
}

export function parseSurgeryPayload(payload: string | null | undefined): { answer: SurgeryAnswer; id: string } | null {
  const m = /^ZAGENT_SX_(OK|ASK):([0-9a-f-]{36})$/i.exec(String(payload || ""));
  return m ? { answer: m[1].toUpperCase() === "OK" ? "confirm" : "question", id: m[2] } : null;
}
