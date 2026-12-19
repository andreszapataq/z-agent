import {
  KAPSO_PROXY_BASE,
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
  type TemplateMessage,
  type WhatsAppCreds,
} from "../whatsapp";
import type { HttpErrorLike } from "../safe-error";
import { isAllowedRecipient, type OutboundMode } from "./mode";
import { describeSendError, sendErrorFromResponse, type SendErrorInfo } from "./recipients";
import type { OutboundChannel, OutboundKind } from "./types";

// ============================================================
// Envío por el canal de salida, según WA_OUTBOUND_MODE
// ============================================================
// Único punto que habla con Kapso para el canal de salida. Los flujos
// (seguimientos, visita virtual, cirugías) deciden QUÉ enviar; aquí se decide SI sale
// y por dónde: off/dry_run no llaman a Kapso, sandbox manda texto por el
// número sandbox, live manda la plantilla por el número del comercial.

export type SendRequest = {
  channel: OutboundChannel;
  // Celular en formato +573XXXXXXXXX (ya validado por el flujo).
  to: string;
  kind: OutboundKind;
  template: TemplateMessage;
};

export type SendOutcome =
  | { status: "sent"; wamid: string; mode: "sandbox" | "live" }
  | { status: "dry_run" }
  | { status: "blocked"; reason: "mode_off" | "not_in_allowlist" | "channel_incomplete" | "sandbox_not_configured" };

// Kapso/Meta rechazó el envío. `info` trae el código para decidir (p. ej.
// baja de marketing) y `message` ya está en palabras para el comercial.
export class OutboundSendError extends Error {
  info: SendErrorInfo;
  status?: number;
  constructor(info: SendErrorInfo, status?: number) {
    super(describeSendError(info));
    this.name = "OutboundSendError";
    this.info = info;
    this.status = status;
  }
}

export type Transport = {
  sendTemplate(creds: WhatsAppCreds, to: string, template: TemplateMessage): Promise<string | null>;
  sendText(creds: WhatsAppCreds, to: string, text: string): Promise<string | null>;
};

export const kapsoTransport: Transport = {
  sendTemplate: sendWhatsAppTemplate,
  sendText: sendWhatsAppMessage,
};

export type SenderDeps = {
  mode: OutboundMode;
  allowlist: Set<string>;
  sandbox: { phoneId: string | null; apiKey: string | null };
  transport: Transport;
  log(action: string, details: Record<string, unknown>): Promise<void>;
};

// Descripción legible de una plantilla (sin su texto, que vive en Meta): la
// usan dry_run (activity_log) y sandbox (texto que llega al número de prueba).
export function describeTemplate(t: TemplateMessage): string {
  const vars = t.body.map((p, i) => `${p.name || `{{${i + 1}}}`}=${p.text}`).join(", ");
  const parts = [`Plantilla «${t.name}» (${t.lang})`];
  if (vars) parts.push(`variables: ${vars}`);
  if (t.headerImageUrl) parts.push(`imagen: ${t.headerImageUrl}`);
  return parts.join(" · ");
}

export async function sendOutbound(req: SendRequest, deps: SenderDeps): Promise<SendOutcome> {
  const { mode } = deps;
  if (mode === "off") return { status: "blocked", reason: "mode_off" };
  if (!isAllowedRecipient(mode, req.to, deps.allowlist)) return { status: "blocked", reason: "not_in_allowlist" };

  if (mode === "dry_run") {
    await deps.log("wa_outbound_dry_run", {
      kind: req.kind,
      to: req.to,
      template: req.template.name,
      lang: req.template.lang,
      body: req.template.body,
      header_image: req.template.headerImageUrl || null,
    });
    return { status: "dry_run" };
  }

  let creds: WhatsAppCreds;
  if (mode === "sandbox") {
    const token = deps.sandbox.apiKey || req.channel.api_key;
    if (!deps.sandbox.phoneId || !token) return { status: "blocked", reason: "sandbox_not_configured" };
    creds = { provider: "kapso", phoneId: deps.sandbox.phoneId, token, baseUrl: KAPSO_PROXY_BASE };
  } else {
    if (!req.channel.api_key || !req.channel.phone_number_id || !req.template.name) {
      return { status: "blocked", reason: "channel_incomplete" };
    }
    creds = { provider: "kapso", phoneId: req.channel.phone_number_id, token: req.channel.api_key, baseUrl: KAPSO_PROXY_BASE };
  }

  let wamid: string | null;
  try {
    wamid =
      mode === "sandbox"
        ? await deps.transport.sendText(creds, req.to, `[Sandbox Z-Agent] ${describeTemplate(req.template)}`)
        : await deps.transport.sendTemplate(creds, req.to, req.template);
  } catch (err) {
    // lib/whatsapp ya relanza los errores sin cabeceras (toSafeError).
    const e = err as HttpErrorLike;
    throw new OutboundSendError(sendErrorFromResponse(e?.response?.data, e?.message), e?.response?.status);
  }
  if (!wamid) throw new OutboundSendError({ message: "Kapso respondió sin el id del mensaje" });
  return { status: "sent", wamid, mode };
}
