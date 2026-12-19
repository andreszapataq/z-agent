import { z } from "zod";

const slugRegex = /^[a-z0-9][a-z0-9-_]{1,63}$/;

export const tenantCreateSchema = z.object({
  id: z.string().regex(slugRegex, "id debe ser slug minúsculas/números/guiones (2-64 chars)"),
  name: z.string().min(1).max(120),
  crm_type: z.enum(["hubspot", "native", "salesforce"]).default("native"),
  status: z.enum(["active", "paused"]).optional(),
  whatsapp_phone_id: z.string().max(64).nullable().optional(),
  whatsapp_token: z.string().max(2048).nullable().optional(),
  whatsapp_provider: z.enum(["meta", "kapso"]).optional(),
  owner_number: z
    .string()
    .regex(/^\d{8,16}$/, "owner_number debe ser dígitos en formato E.164 sin '+'")
    .nullable()
    .optional(),
  authorized_numbers: z
    .array(z.string().regex(/^\d{8,16}$/, "Cada número autorizado debe ser dígitos en formato E.164 sin '+'"))
    .max(10)
    .optional(),
  notification_numbers: z
    .array(z.string().regex(/^\d{8,16}$/, "Cada número de avisos debe ser dígitos en formato E.164 sin '+'"))
    .max(10)
    .optional(),
  hubspot_token: z.string().max(2048).nullable().optional(),
  hubspot_owner_id: z
    .string()
    .regex(/^\d+$/, "hubspot_owner_id debe ser numérico (ID de HubSpot)")
    .max(32)
    .nullable()
    .optional(),
  system_prompt: z.string().max(20000).nullable().optional(),

  // Proposal notification config
  proposal_stage_id: z.string().max(64).nullable().optional(),
  proposal_email_template_id: z.string().max(64).nullable().optional(),

  // Mapeo de stages en español → stageId real del pipeline del tenant
  stage_map: z.record(z.string()).nullable().optional(),

  // Resumen diario de tareas pendientes via WhatsApp libre
  daily_digest_enabled: z.boolean().optional(),

  // API del generador de propuestas (PDF). Solo https.
  proposals_api_url: z
    .string()
    .url()
    .max(512)
    .refine((u) => u.startsWith("https://"), "proposals_api_url debe ser https")
    .nullable()
    .optional(),
  proposals_api_secret: z.string().max(512).nullable().optional(),
});

export const tenantUpdateSchema = tenantCreateSchema.partial().extend({
  name: z.string().min(1).max(120).optional(),
});

export type TenantCreateInput = z.infer<typeof tenantCreateSchema>;
export type TenantUpdateInput = z.infer<typeof tenantUpdateSchema>;

// Canal de salida (WhatsApp del comercial por Kapso). api_key y webhook_secret
// llegan enmascarados o vacíos cuando no cambian (ver dropUnchangedFields).
const templateParamSchema = z.union([
  z.enum(["first_name", "company", "sender_label", "piece_title"]),
  z.object({ name: z.string().min(1).max(64), value: z.enum(["first_name", "company", "sender_label", "piece_title"]) }),
]);

const SURGERY_TOKENS = ["doctor", "patient", "material", "institution", "surgery_date", "sender_label"] as const;
const surgeryParamSchema = z.union([
  z.enum(SURGERY_TOKENS),
  z.object({ name: z.string().min(1).max(64), value: z.enum(SURGERY_TOKENS) }),
]);

export const outboundChannelSchema = z.object({
  api_key: z.string().max(2048).nullable().optional(),
  phone_number_id: z.string().regex(/^\d{5,32}$/, "phone_number_id debe ser numérico").nullable().optional(),
  display_phone: z.string().max(32).nullable().optional(),
  sender_label: z.string().max(60).nullable().optional(),
  webhook_secret: z.string().max(512).nullable().optional(),
  followup_template_name: z.string().regex(/^[a-z0-9_]{1,512}$/, "nombre de plantilla: minúsculas, números y _").nullable().optional(),
  followup_template_lang: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/, "idioma como es o es_CO").optional(),
  followup_template_params: z.array(templateParamSchema).max(10).optional(),
  opt_out_button_index: z.number().int().min(0).max(9).nullable().optional(),
  followups_enabled: z.boolean().optional(),
  virtual_visits_enabled: z.boolean().optional(),
  surgeries_enabled: z.boolean().optional(),
  surgery_template_name: z.string().regex(/^[a-z0-9_]{1,512}$/, "nombre de plantilla: minúsculas, números y _").nullable().optional(),
  surgery_template_lang: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/, "idioma como es o es_CO").optional(),
  surgery_template_params: z.array(surgeryParamSchema).max(10).optional(),
  surgery_image_url: z.string().url().startsWith("https://", "la imagen debe ser https").max(2048).nullable().optional(),
  recipient_exclusions: z
    .object({
      companies: z.array(z.string().min(1).max(120)).max(50).optional(),
      keywords: z.array(z.string().min(1).max(60)).max(50).optional(),
    })
    .optional(),
});

export type OutboundChannelInput = z.infer<typeof outboundChannelSchema>;
