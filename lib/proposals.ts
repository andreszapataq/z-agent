import axios from "axios";
import type { Tenant } from "./tenants";
import type { CrmAdapter } from "./crm/types";
import { credsFromTenant, sendWhatsAppDocument, uploadWhatsAppMedia } from "./whatsapp";
import { safeError } from "./safe-error";

// ============================================================
// Propuestas económicas (PDF) desde WhatsApp
// ============================================================
// El PDF no se arma aquí: lo genera la API del cliente (para QNA,
// qna-propuestas → POST /api/proposals), que es la dueña de la plantilla y de
// las listas de precios. Z-Agent solo junta los datos en la conversación,
// pide el PDF, se lo envía al comercial por WhatsApp y lo adjunta en el CRM.
//
// El correo al cliente lo envía el comercial desde HubSpot con la plantilla
// de propuesta (la API de HubSpot no envía correos 1:1 en Sales Starter).
// Ese envío es el que dispara el cron: mueve el deal a "propuesta" y crea la
// tarea de seguimiento (ver lib/hubspot-poll.ts).

export const CLIENT_TYPES = ["ips", "distribuidor"] as const;
export const PAYMENT_TERMS = ["30", "60", "90", "contado"] as const;
export const MAX_DISCOUNT = 50;

export type ClientType = (typeof CLIENT_TYPES)[number];
export type PaymentTerms = (typeof PAYMENT_TERMS)[number];

export type ProposalParams = {
  type: ClientType;
  institution: string;
  contactName: string;
  contactRole: string;
  city: string;
  discount: number;
  paymentTerms: PaymentTerms;
};

const PAYMENT_LABELS: Record<PaymentTerms, string> = {
  "30": "pago a 30 días",
  "60": "pago a 60 días",
  "90": "pago a 90 días",
  contado: "de contado",
};

export function paymentLabel(p: PaymentTerms): string {
  return PAYMENT_LABELS[p];
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

// Valida lo que manda el modelo antes de llamar a la API, con las mismas
// reglas que ella (descuento 0–50, plazos 30/60/90/contado). Los errores van
// en español para que el agente le pida al usuario el dato exacto.
export function validateProposalParams(
  input: Record<string, unknown>
): { ok: true; params: ProposalParams } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  const type = str(input.client_type) as ClientType;
  if (!CLIENT_TYPES.includes(type)) errors.push("falta el tipo de cliente: ips o distribuidor");

  const institution = str(input.institution);
  if (!institution) errors.push("falta el nombre de la institución");
  const contactName = str(input.contact_name);
  if (!contactName) errors.push("falta el nombre del contacto");
  const contactRole = str(input.contact_role);
  if (!contactRole) errors.push("falta el cargo del contacto");
  const city = str(input.city);
  if (!city) errors.push("falta la ciudad - departamento");

  const discount = typeof input.discount === "string" ? Number(input.discount) : input.discount;
  if (typeof discount !== "number" || !Number.isFinite(discount) || discount < 0 || discount > MAX_DISCOUNT) {
    errors.push(`el descuento debe ser un número entre 0 y ${MAX_DISCOUNT}`);
  }

  const paymentTerms = String(input.payment_terms ?? "").trim().toLowerCase() as PaymentTerms;
  if (!PAYMENT_TERMS.includes(paymentTerms)) {
    errors.push("la condición de pago debe ser 30, 60, 90 o contado");
  }

  for (const [label, v] of [
    ["institución", institution],
    ["contacto", contactName],
    ["cargo", contactRole],
    ["ciudad", city],
  ] as const) {
    if (v.length > 200) errors.push(`${label} supera 200 caracteres`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    params: {
      type,
      institution,
      contactName,
      contactRole,
      city,
      discount: discount as number,
      paymentTerms,
    },
  };
}

// Nombre del archivo que devuelve la API (X-Proposal-Filename, codificado con
// encodeURIComponent). Si no llega o es inválido, se arma uno genérico.
export function fileNameFromHeader(header: unknown, institution: string): string {
  if (typeof header === "string" && header) {
    try {
      const name = decodeURIComponent(header).replace(/[\\/]/g, " ").trim();
      if (name.toLowerCase().endsWith(".pdf")) return name;
    } catch {
      /* header mal codificado: usamos el genérico */
    }
  }
  const safe = institution.replace(/[^\p{L}\p{N} .]/gu, "").replace(/\s+/g, " ").trim();
  return `Propuesta - ${safe || "cliente"}.pdf`;
}

// Pide el PDF a la API del tenant. Los errores se rearman como Error simple
// (sin config de axios, que lleva el Authorization con el secreto).
export async function fetchProposalPdf(
  url: string,
  secret: string,
  p: ProposalParams
): Promise<{ data: Buffer; fileName: string }> {
  try {
    const res = await axios.post<ArrayBuffer>(
      url,
      {
        type: p.type,
        institution: p.institution,
        contactName: p.contactName,
        contactRole: p.contactRole,
        city: p.city,
        discount: p.discount,
        paymentTermsKey: p.paymentTerms,
      },
      {
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        responseType: "arraybuffer",
        timeout: 25_000,
        maxContentLength: 10 * 1024 * 1024,
      }
    );
    const contentType = String(res.headers["content-type"] || "");
    if (!contentType.includes("application/pdf")) {
      throw new Error(`la API de propuestas no devolvió un PDF (content-type: ${contentType || "vacío"})`);
    }
    return {
      data: Buffer.from(res.data),
      fileName: fileNameFromHeader(res.headers["x-proposal-filename"], p.institution),
    };
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (!status) {
      throw new Error(`no se pudo conectar con la API de propuestas: ${(err as Error)?.message || err}`);
    }
    // El cuerpo de error llega como arraybuffer (responseType); es JSON.
    let detail = "";
    const body = (err as { response?: { data?: unknown } }).response?.data;
    if (body instanceof ArrayBuffer || Buffer.isBuffer(body)) {
      try {
        const parsed = JSON.parse(Buffer.from(body as ArrayBuffer).toString("utf8"));
        detail = [parsed.error, ...(Array.isArray(parsed.details) ? parsed.details : [])]
          .filter(Boolean)
          .join("; ");
      } catch {
        /* cuerpo no JSON */
      }
    }
    throw new Error(`la API de propuestas respondió ${status}${detail ? `: ${detail}` : ""}`);
  }
}

export type DeliverProposalResult = {
  status: "sent";
  file_name: string;
  whatsapp: string;
  crm: string;
};

// Genera la propuesta, la envía al comercial (`to`) por WhatsApp como
// documento y la adjunta en el CRM. Falla (throw) si no hay PDF o si no se
// pudo enviar por WhatsApp; el adjunto en el CRM es best-effort y su
// resultado se reporta en `crm` para que el agente se lo diga al usuario.
export async function deliverProposal(args: {
  tenant: Tenant;
  crm: CrmAdapter;
  to: string;
  params: ProposalParams;
  contactId?: string;
  dealId?: string;
}): Promise<DeliverProposalResult> {
  const { tenant, crm, to, params } = args;
  if (!tenant.proposals_api_url || !tenant.proposals_api_secret) {
    throw new Error("la generación de propuestas no está configurada para este cliente");
  }
  const creds = credsFromTenant(tenant);
  if (!creds) throw new Error("el canal de WhatsApp del tenant no está configurado");

  const { data, fileName } = await fetchProposalPdf(
    tenant.proposals_api_url,
    tenant.proposals_api_secret,
    params
  );

  const mediaId = await uploadWhatsAppMedia(creds, data, "application/pdf", fileName);
  const caption = `Propuesta para ${params.institution.toUpperCase()}: ${params.discount}% de descuento, ${paymentLabel(params.paymentTerms)}.`;
  await sendWhatsAppDocument(creds, to, mediaId, fileName, caption);

  let crmStatus: string;
  if (!args.contactId && !args.dealId) {
    crmStatus = "no se adjuntó en el CRM: no se indicó contacto ni deal";
  } else if (!crm.attachFile) {
    crmStatus = "no se adjuntó: este CRM no guarda archivos";
  } else {
    try {
      await crm.attachFile({
        contactId: args.contactId,
        dealId: args.dealId,
        fileName,
        mimeType: "application/pdf",
        data,
        note:
          `Propuesta económica generada por Z-Agent: ${params.institution} — ` +
          `${params.type === "ips" ? "precios IPS" : "precios distribuidor"}, ` +
          `${params.discount}% de descuento, ${paymentLabel(params.paymentTerms)}. ` +
          `Pendiente de envío al cliente desde HubSpot con la plantilla de propuesta.`,
      });
      const where = [args.contactId && "contacto", args.dealId && "deal"].filter(Boolean).join(" y ");
      crmStatus = `adjunta en HubSpot (nota con el PDF en el ${where})`;
    } catch (err) {
      const { status, message } = safeError(err);
      console.error("[proposals] attachFile falló:", safeError(err));
      crmStatus =
        status === 403
          ? "no se adjuntó en HubSpot: a la llave de HubSpot le falta el permiso de archivos (files.write)"
          : `no se adjuntó en HubSpot: ${message}`;
    }
  }

  return { status: "sent", file_name: fileName, whatsapp: "PDF enviado en este chat", crm: crmStatus };
}
