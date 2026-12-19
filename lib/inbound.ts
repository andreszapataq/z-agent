import { WhatsAppCreds, downloadMedia } from "./whatsapp";
import type { HttpErrorLike } from "./safe-error";
import { maskLongNumbers } from "./patient-data";

// ============================================================
// Mensajes entrantes → entrada del agente
// ============================================================
// El comercial no solo escribe: reenvía contactos de WhatsApp, fotos (tarjetas,
// órdenes de cirugía) y PDF. Las notas de voz se responden pidiendo dictado por
// teclado. Aquí convertimos cada tipo de mensaje de la Cloud API (mismo formato
// con Meta directo o con Kapso) en una entrada uniforme para el agente: texto +
// imágenes o PDF opcionales.

export type AgentImage = { mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string };

export type AgentDocument = { name: string; data: string };

export type AgentInput = {
  // Texto que ve el modelo y que queda en la memoria de conversación.
  text: string;
  // Imágenes (base64) para que el modelo las lea con visión. No se guardan en
  // la memoria; solo su descripción textual en `text`.
  images?: AgentImage[];
  // PDF (base64). Igual que las imágenes: el modelo lo lee en este turno y no
  // se guarda; en la memoria queda solo el nombre del archivo.
  documents?: AgentDocument[];
};

export type InboundResult = { ok: true; input: AgentInput } | { ok: false; reply: string };

// Forma de los mensajes de la Cloud API que leemos (Meta directo o Kapso
// reenviando el payload de Meta). Solo los campos que usa el código.
export type WhatsAppSharedContact = {
  name?: { formatted_name?: string; prefix?: string; first_name?: string; middle_name?: string; last_name?: string };
  org?: { title?: string; company?: string; department?: string };
  phones?: Array<{ phone?: string; wa_id?: string; type?: string }>;
  emails?: Array<{ email?: string }>;
  addresses?: Array<{ street?: string; city?: string; state?: string }>;
};

export type WhatsAppInboundMessage = {
  id?: string;
  from: string;
  type?: string;
  text?: { body?: string };
  contacts?: WhatsAppSharedContact[];
  image?: { id?: string; caption?: string };
  document?: { id?: string; caption?: string; filename?: string; mime_type?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
};

// Cuerpo del webhook: entry[].changes[].value con los mensajes y el número.
export type WhatsAppWebhookBody = {
  entry?: Array<{
    changes?: Array<{
      value?: { messages?: WhatsAppInboundMessage[]; metadata?: { phone_number_id?: string } };
    }>;
  }>;
};

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
// Límite de tamaño por imagen de la API de Claude.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Una orden pesa menos de 1 MB. La API acepta más, pero en base64 y con el loop
// del agente un PDF grande agota el tiempo del webhook.
const MAX_PDF_BYTES = 10 * 1024 * 1024;

export const UNSUPPORTED_REPLY =
  "Por ahora puedo leer mensajes de texto, fotos, archivos PDF y contactos compartidos. ¿Me lo puedes enviar de alguna de esas formas?";

const PDF_TYPE = "application/pdf";
export const ONLY_PDF_REPLY = "De los archivos solo puedo leer PDF. ¿Me lo envías en PDF o como foto?";

export const VOICE_NOTE_REPLY =
  "Todavía no puedo escuchar notas de voz 🙉. Para hablarme, usa el micrófono del teclado (el de dictado, no el de WhatsApp): tu voz queda escrita y me llega como texto.";

export async function toAgentInput(message: WhatsAppInboundMessage, creds: WhatsAppCreds): Promise<InboundResult> {
  switch (message?.type) {
    case "text": {
      const body = String(message.text?.body || "").trim();
      return body ? { ok: true, input: { text: body } } : { ok: false, reply: UNSUPPORTED_REPLY };
    }

    case "contacts": {
      const text = formatSharedContacts(message.contacts || []);
      return text ? { ok: true, input: { text } } : { ok: false, reply: UNSUPPORTED_REPLY };
    }

    case "audio": {
      // La API de Claude no recibe audio y no usamos otro proveedor para
      // transcribir: pedimos dictar con el micrófono del teclado, que entrega
      // el texto ya escrito.
      return { ok: false, reply: VOICE_NOTE_REPLY };
    }

    case "image": {
      const id = message.image?.id;
      const caption = String(message.image?.caption || "").trim();
      if (!id) return { ok: false, reply: UNSUPPORTED_REPLY };
      try {
        const { data, mimeType } = await downloadMedia(creds, id);
        if (!IMAGE_TYPES.has(mimeType)) {
          return { ok: false, reply: "Recibí la imagen pero en un formato que no puedo leer. ¿Me la envías como foto (JPG o PNG)?" };
        }
        if (data.length > MAX_IMAGE_BYTES) {
          return { ok: false, reply: "La foto es muy pesada para leerla (más de 5 MB). ¿Me la envías de nuevo con menor calidad?" };
        }
        const text = caption
          ? `📷 Foto enviada con el texto: «${caption}»`
          : "📷 Foto enviada sin texto (puede ser una tarjeta de presentación, los datos de un contacto o la orden de una cirugía).";
        return {
          ok: true,
          input: { text, images: [{ mediaType: mimeType as AgentImage["mediaType"], data: data.toString("base64") }] },
        };
      } catch (err) {
        const e = err as HttpErrorLike;
        console.error("[inbound] image:", e?.response?.status || e?.message);
        return { ok: false, reply: "No pude descargar la foto. ¿Me la envías de nuevo?" };
      }
    }

    case "document": {
      const id = message.document?.id;
      if (!id) return { ok: false, reply: UNSUPPORTED_REPLY };
      const name = String(message.document?.filename || "documento.pdf").replace(/\s+/g, " ").trim().slice(0, 150);
      const caption = String(message.document?.caption || "").trim();
      // Se mira el tipo antes de bajar el archivo: un Excel o un video no sirven.
      const declared = String(message.document?.mime_type || "").split(";")[0].trim();
      if (declared && declared !== PDF_TYPE) return { ok: false, reply: ONLY_PDF_REPLY };
      try {
        const { data, mimeType } = await downloadMedia(creds, id);
        if (mimeType !== PDF_TYPE && declared !== PDF_TYPE) return { ok: false, reply: ONLY_PDF_REPLY };
        if (data.length > MAX_PDF_BYTES) {
          return { ok: false, reply: "El PDF es muy pesado para leerlo (más de 10 MB). ¿Me envías una foto de la página que importa?" };
        }
        const withCaption = caption && caption !== name ? ` con el texto: «${caption}»` : "";
        return {
          ok: true,
          // El texto se guarda; un nombre de archivo puede llevar la cédula.
          input: { text: `📄 PDF enviado: «${maskLongNumbers(name)}»${withCaption}`, documents: [{ name, data: data.toString("base64") }] },
        };
      } catch (err) {
        const e = err as HttpErrorLike;
        console.error("[inbound] document:", e?.response?.status || e?.message);
        return { ok: false, reply: "No pude descargar el PDF. ¿Me lo envías de nuevo?" };
      }
    }

    case "button": {
      const t = String(message.button?.text || "").trim();
      return t ? { ok: true, input: { text: t } } : { ok: false, reply: UNSUPPORTED_REPLY };
    }

    case "interactive": {
      const t = String(
        message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || ""
      ).trim();
      return t ? { ok: true, input: { text: t } } : { ok: false, reply: UNSUPPORTED_REPLY };
    }

    default:
      return { ok: false, reply: UNSUPPORTED_REPLY };
  }
}

// Convierte la tarjeta de contacto de WhatsApp (vCard ya parseada por Meta) en
// texto legible para el agente.
export function formatSharedContacts(contacts: WhatsAppSharedContact[]): string {
  const blocks = (contacts || []).slice(0, 10).map((c) => {
    const lines: string[] = [];
    const name =
      c?.name?.formatted_name ||
      [c?.name?.prefix, c?.name?.first_name, c?.name?.middle_name, c?.name?.last_name].filter(Boolean).join(" ");
    if (name) lines.push(`Nombre: ${name}`);
    const title = c?.org?.title;
    const company = [c?.org?.company, c?.org?.department].filter(Boolean).join(" · ");
    if (title) lines.push(`Cargo: ${title}`);
    if (company) lines.push(`Empresa: ${company}`);
    for (const p of c?.phones || []) {
      const num = p?.phone || (p?.wa_id ? `+${p.wa_id}` : "");
      if (num) lines.push(`Teléfono${p?.type ? ` (${p.type})` : ""}: ${num}${p?.wa_id ? " [tiene WhatsApp]" : ""}`);
    }
    for (const e of c?.emails || []) if (e?.email) lines.push(`Correo: ${e.email}`);
    for (const a of c?.addresses || []) {
      const addr = [a?.street, a?.city, a?.state].filter(Boolean).join(", ");
      if (addr) lines.push(`Dirección: ${addr}`);
    }
    return lines.join("\n");
  }).filter(Boolean);

  if (blocks.length === 0) return "";
  const header = blocks.length === 1 ? "📇 Contacto compartido:" : `📇 ${blocks.length} contactos compartidos:`;
  return `${header}\n${blocks.join("\n---\n")}`;
}
