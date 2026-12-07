import axios from "axios";
import crypto from "crypto";
import { safeError, toSafeError } from "./safe-error";

// ============================================================
// Canal de WhatsApp: Meta directo o Kapso
// ============================================================
// Z-Agent habla el formato de la WhatsApp Cloud API de Meta. Kapso expone un
// proxy compatible con Graph: misma ruta y mismo cuerpo, solo cambia el host
// y la autenticación (X-API-Key del proyecto de Kapso en vez del token de
// Meta). Por eso el resto del código no sabe por cuál canal sale el mensaje:
// cada tenant elige `whatsapp_provider` y aquí se resuelve la URL y headers.
//
//   meta  → https://graph.facebook.com/{v}/...   Authorization: Bearer <token Meta>
//   kapso → https://app.kapso.ai/api/meta/{v}/... X-API-Key: <API key Kapso>
//
// En ambos casos la credencial vive en `tenant.whatsapp_token`.

const GRAPH_API_VERSION = "v22.0";
const META_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
const KAPSO_BASE = `https://app.kapso.ai/api/meta/${GRAPH_API_VERSION}`;

export type WhatsAppProvider = "meta" | "kapso";

export type WhatsAppCreds = {
  phoneId: string;
  token: string;
  provider: WhatsAppProvider;
  // Base de la API, si no es la de por defecto del proveedor. La usa el canal
  // de salida (lib/outbound), que va por la URL actual del proxy de Kapso.
  baseUrl?: string;
};

// URL del proxy de Meta de Kapso según su referencia actual (api.kapso.ai).
// El canal del agente sigue en KAPSO_BASE; el canal de salida usa esta.
export const KAPSO_PROXY_BASE = "https://api.kapso.ai/meta/whatsapp/v24.0";

// Construye las credenciales desde un tenant. Devuelve null si faltan datos.
export function credsFromTenant(t: {
  whatsapp_phone_id: string | null;
  whatsapp_token: string | null;
  whatsapp_provider?: string | null;
}): WhatsAppCreds | null {
  if (!t.whatsapp_phone_id || !t.whatsapp_token) return null;
  return {
    phoneId: t.whatsapp_phone_id,
    token: t.whatsapp_token,
    provider: t.whatsapp_provider === "kapso" ? "kapso" : "meta",
  };
}

export function apiBase(provider: WhatsAppProvider): string {
  return provider === "kapso" ? KAPSO_BASE : META_BASE;
}

function baseFor(creds: Pick<WhatsAppCreds, "provider" | "baseUrl">): string {
  return creds.baseUrl || apiBase(creds.provider);
}

export function authHeaders(creds: Pick<WhatsAppCreds, "provider" | "token">): Record<string, string> {
  return creds.provider === "kapso"
    ? { "X-API-Key": creds.token }
    : { Authorization: `Bearer ${creds.token}` };
}

// Los errores de axios llevan las cabeceras (con el token) en `config` y
// `request`; los relanzamos ya limpios para que ningún llamador pueda
// registrarlos por accidente. Se conservan `response.status` y `response.data`.
// Devuelve el id del mensaje (wamid) cuando la API lo trae.
async function postMessage(creds: WhatsAppCreds, payload: Record<string, unknown>): Promise<string | null> {
  try {
    const res = await axios.post(
      `${baseFor(creds)}/${creds.phoneId}/messages`,
      { messaging_product: "whatsapp", ...payload },
      { headers: authHeaders(creds) }
    );
    const id = res.data?.messages?.[0]?.id;
    return id ? String(id) : null;
  } catch (err) {
    throw toSafeError(err);
  }
}

export async function sendWhatsAppMessage(creds: WhatsAppCreds, to: string, text: string): Promise<string | null> {
  return postMessage(creds, { to, type: "text", text: { body: text } });
}

// Sube un archivo a WhatsApp y devuelve su media_id (válido ~30 días en Meta).
// Mismo endpoint en Meta y en el proxy de Kapso: POST /{phone_id}/media,
// multipart con `messaging_product`, `type` y `file`.
export async function uploadWhatsAppMedia(
  creds: WhatsAppCreds,
  data: Buffer,
  mimeType: string,
  fileName: string
): Promise<string> {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  form.append("file", new Blob([new Uint8Array(data)], { type: mimeType }), fileName);
  try {
    const res = await axios.post(`${baseFor(creds)}/${creds.phoneId}/media`, form, {
      headers: authHeaders(creds),
      maxBodyLength: 20 * 1024 * 1024,
    });
    const id = res.data?.id;
    if (!id) throw new Error("WhatsApp no devolvió el id del archivo subido");
    return String(id);
  } catch (err) {
    throw toSafeError(err);
  }
}

// Envía un documento (PDF) ya subido con uploadWhatsAppMedia. `filename` es el
// nombre que ve quien lo recibe; `caption` es el texto bajo el archivo.
export async function sendWhatsAppDocument(
  creds: WhatsAppCreds,
  to: string,
  mediaId: string,
  filename: string,
  caption?: string
): Promise<void> {
  await postMessage(creds, {
    to,
    type: "document",
    document: { id: mediaId, filename, ...(caption ? { caption } : {}) },
  });
}

// Variable del cuerpo de una plantilla. Con `name`, va como parámetro con
// nombre (plantillas de formato "named"); sin él, posicional ({{1}}, {{2}}…).
export type TemplateBodyParam = { text: string; name?: string };

export type TemplateMessage = {
  name: string;
  lang: string;
  body: TemplateBodyParam[];
  // Imagen del encabezado (plantillas con encabezado IMAGE): URL pública.
  headerImageUrl?: string;
  // Botones de respuesta rápida a los que se les fija un payload propio, para
  // reconocer la respuesta en el webhook (p. ej. el botón de baja).
  quickReplyPayloads?: Array<{ index: number; payload: string }>;
};

// Cuerpo `template` de la Cloud API (mismo con Meta y con el proxy de Kapso).
export function buildTemplatePayload(t: TemplateMessage): Record<string, unknown> {
  const components: Record<string, unknown>[] = [];
  if (t.headerImageUrl) {
    components.push({ type: "header", parameters: [{ type: "image", image: { link: t.headerImageUrl } }] });
  }
  if (t.body.length > 0) {
    components.push({
      type: "body",
      parameters: t.body.map((p) => ({ type: "text", text: p.text, ...(p.name ? { parameter_name: p.name } : {}) })),
    });
  }
  for (const b of t.quickReplyPayloads || []) {
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: String(b.index),
      parameters: [{ type: "payload", payload: b.payload }],
    });
  }
  return { name: t.name, language: { code: t.lang }, components };
}

// Envía un mensaje basado en un template aprobado por Meta.
// Necesario para mensajes proactivos (fuera de la ventana de 24h del cliente).
// Devuelve el wamid que asigna la API.
export async function sendWhatsAppTemplate(
  creds: WhatsAppCreds,
  to: string,
  template: TemplateMessage
): Promise<string | null> {
  return postMessage(creds, { to, type: "template", template: buildTemplatePayload(template) });
}

// Marca el mensaje como leído y muestra "escribiendo…" mientras el agente
// trabaja (Meta lo apaga solo al responder o a los 25 s). Best-effort: si
// falla no interrumpe nada.
export async function markReadWithTyping(creds: WhatsAppCreds, messageId: string): Promise<void> {
  try {
    await postMessage(creds, {
      status: "read",
      message_id: messageId,
      typing_indicator: { type: "text" },
    });
  } catch (e) {
    console.warn("[whatsapp] markRead falló:", safeError(e));
  }
}

// Descarga un archivo recibido (audio, imagen) a partir de su media_id.
// - Meta: GET /{media_id} devuelve una `url` temporal que se descarga con el
//   mismo Bearer token.
// - Kapso: GET /{media_id}?phone_number_id=… devuelve `download_url` (servida
//   por Kapso) y la `url` original de Meta. Preferimos `download_url`; la
//   API key solo se envía si el host es de Kapso.
export async function downloadMedia(
  creds: WhatsAppCreds,
  mediaId: string
): Promise<{ data: Buffer; mimeType: string }> {
  try {
    return await fetchMedia(creds, mediaId);
  } catch (err) {
    throw toSafeError(err);
  }
}

async function fetchMedia(
  creds: WhatsAppCreds,
  mediaId: string
): Promise<{ data: Buffer; mimeType: string }> {
  const base = baseFor(creds);
  const meta = await axios.get(`${base}/${mediaId}`, {
    headers: authHeaders(creds),
    params: creds.provider === "kapso" ? { phone_number_id: creds.phoneId } : undefined,
  });
  const info = meta.data || {};
  const url: string | undefined =
    creds.provider === "kapso" ? info.download_url || info.url : info.url;
  if (!url) throw new Error("La API no devolvió URL de descarga para el archivo");

  const headers =
    creds.provider === "meta"
      ? authHeaders(creds)
      : isKapsoHost(url)
        ? authHeaders(creds)
        : {};
  const file = await axios.get<ArrayBuffer>(url, {
    headers,
    responseType: "arraybuffer",
    maxContentLength: 20 * 1024 * 1024,
  });
  const mimeType = String(info.mime_type || file.headers["content-type"] || "application/octet-stream")
    .split(";")[0]
    .trim();
  return { data: Buffer.from(file.data), mimeType };
}

export function isKapsoHost(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "kapso.ai" || h.endsWith(".kapso.ai");
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Verificación de firma del webhook
// ------------------------------------------------------------
// Meta firma el cuerpo crudo con HMAC-SHA256 usando el App Secret y lo envía
// en `x-hub-signature-256` con formato "sha256=<hex>".
export function verifyMetaSignature(rawBody: string, signatureHeader: string | null): boolean {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret || !signatureHeader) return false;
  const expected =
    "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  return safeEqual(signatureHeader, expected);
}

// Kapso reenvía el payload de Meta tal cual y lo firma con el `secret_key`
// que definimos al crear el webhook: HMAC-SHA256 en hex, sin prefijo, en el
// header `x-webhook-signature`.
export function verifyKapsoSignature(rawBody: string, signatureHeader: string | null): boolean {
  return verifyHmacHexSignature(rawBody, signatureHeader, process.env.KAPSO_WEBHOOK_SECRET);
}

// HMAC-SHA256 del cuerpo crudo en hex (con o sin "sha256="), comparado en
// tiempo constante. Lo usan el webhook del agente (Kapso) y el del canal de
// salida, cada uno con su secreto.
export function verifyHmacHexSignature(rawBody: string, signatureHeader: string | null, secret: string | null | undefined): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return safeEqual(signatureHeader.trim().replace(/^sha256=/, ""), expected);
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
