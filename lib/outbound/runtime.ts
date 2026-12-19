import crypto from "crypto";
import { getTenant, type Tenant } from "../tenants";
import { credsFromTenant, sendWhatsAppMessage } from "../whatsapp";
import { saveConversationTurn } from "../conversation";
import { formatForWhatsApp } from "../whatsapp-format";
import { safeError } from "../safe-error";
import { digitsOnly, notificationRecipients } from "../authorized";
import { maskPhone } from "./recipients";
import { getKv } from "./kv";
import { getAllowlist, getOutboundMode, sandboxConfig } from "./mode";
import { kapsoTransport, sendOutbound, type SendRequest } from "./sender";
import { HubSpotOutboundClient } from "./hubspot-client";
import { followupRepo, logActivity, optOutRepo, outboundMessageRepo, pieceRepo, surgeryRepo } from "./store";
import type { FollowupDeps } from "./followups";
import type { VirtualVisitDeps } from "./virtual-visit";
import type { SurgeryDeps } from "./surgery";
import type { WebhookDeps } from "./webhook-events";

// ============================================================
// Dependencias reales de los flujos del canal de salida
// ============================================================
// Los flujos (followups, virtual-visit, webhook-events) reciben todo por
// parámetro para poder probarlos con mocks; aquí se arman con Supabase,
// Upstash, Kapso y HubSpot de verdad.

function send(tenantId: string) {
  return (req: SendRequest) =>
    sendOutbound(req, {
      mode: getOutboundMode(),
      allowlist: getAllowlist(),
      sandbox: sandboxConfig(),
      transport: kapsoTransport,
      log: (action, details) => logActivity(tenantId, action, details),
    });
}

// Aviso por el NÚMERO DEL AGENTE (texto libre: requiere la ventana de 24 h
// abierta con cada destinatario). Llega a quienes reciben los avisos del tenant
// y, si se indica, también a `phone` (quien pidió el envío). Queda en la
// memoria de conversación de cada uno, para que pueda responder sobre el aviso
// ("¿cuál falló?"). Un fallo con uno no frena a los demás.
export async function notifyViaAgent(tenant: Tenant, phone: string | null, text: string): Promise<void> {
  const targets = Array.from(new Set([digitsOnly(phone), ...notificationRecipients(tenant)].filter(Boolean)));
  const creds = credsFromTenant(tenant);
  if (targets.length === 0 || !creds) {
    await logActivity(tenant.id, "wa_owner_notice_skipped", { reason: !creds ? "sin credenciales" : "sin número", text });
    return;
  }
  const body = formatForWhatsApp(text);
  for (const to of targets) {
    try {
      await sendWhatsAppMessage(creds, to, body);
      await saveConversationTurn(tenant.id, to, "assistant", body);
      await logActivity(tenant.id, "wa_owner_notice_sent", { to: maskPhone(to), text: body });
    } catch (err) {
      await logActivity(tenant.id, "wa_owner_notice_failed", { to: maskPhone(to), text: body, error: safeError(err) });
    }
  }
}

export function hubspotFor(tenant: Tenant): HubSpotOutboundClient | null {
  return tenant.crm_type === "hubspot" && tenant.hubspot_token ? HubSpotOutboundClient.fromToken(tenant.hubspot_token) : null;
}

export function followupDeps(tenant: Tenant): FollowupDeps | null {
  const hubspot = hubspotFor(tenant);
  if (!hubspot) return null;
  return {
    now: () => new Date(),
    mode: getOutboundMode(),
    repo: followupRepo,
    optOuts: optOutRepo,
    outbound: outboundMessageRepo,
    hubspot,
    kv: getKv(),
    send: send(tenant.id),
    notifyOwner: (text) => notifyViaAgent(tenant, null, text),
    log: (action, details) => logActivity(tenant.id, action, details),
  };
}

export function virtualVisitDeps(tenant: Tenant): VirtualVisitDeps | null {
  const hubspot = hubspotFor(tenant);
  if (!hubspot) return null;
  return {
    now: () => new Date(),
    mode: getOutboundMode(),
    allowlist: getAllowlist(),
    kv: getKv(),
    hubspot,
    pieces: pieceRepo,
    optOuts: optOutRepo,
    outbound: outboundMessageRepo,
    send: send(tenant.id),
    log: (action, details) => logActivity(tenant.id, action, details),
    newId: () => crypto.randomUUID(),
  };
}

export function surgeryDeps(tenant: Tenant): SurgeryDeps | null {
  const hubspot = hubspotFor(tenant);
  if (!hubspot) return null;
  return {
    now: () => new Date(),
    mode: getOutboundMode(),
    allowlist: getAllowlist(),
    kv: getKv(),
    hubspot,
    surgeries: surgeryRepo,
    optOuts: optOutRepo,
    outbound: outboundMessageRepo,
    send: send(tenant.id),
    log: (action, details) => logActivity(tenant.id, action, details),
    newId: () => crypto.randomUUID(),
  };
}

export function webhookDeps(tenantId: string | null): WebhookDeps {
  const tenants = new Map<string, Promise<Tenant | null>>();
  const tenantOf = (id: string) => {
    if (!tenants.has(id)) tenants.set(id, getTenant(id));
    return tenants.get(id)!;
  };
  return {
    tenantId,
    messages: outboundMessageRepo,
    followups: followupRepo,
    surgeries: surgeryRepo,
    hubspotFor: async (id) => {
      const t = await tenantOf(id);
      return t ? hubspotFor(t) : null;
    },
    optOuts: optOutRepo,
    notify: async (id, phone, text) => {
      const t = await tenantOf(id);
      if (t) await notifyViaAgent(t, phone, text);
    },
    log: logActivity,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
