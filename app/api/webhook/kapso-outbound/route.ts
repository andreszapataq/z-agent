import { NextRequest, NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { verifyHmacHexSignature } from "@/lib/whatsapp";
import { safeError } from "@/lib/safe-error";
import { getKv } from "@/lib/outbound/kv";
import { sandboxConfig } from "@/lib/outbound/mode";
import { loadChannelByPhoneId } from "@/lib/outbound/store";
import { handleKapsoDeliveries, parseKapsoDeliveries, phoneNumberIdOf } from "@/lib/outbound/webhook-events";
import { webhookDeps } from "@/lib/outbound/runtime";

// ============================================================
// Webhook del canal de salida (número del comercial en Kapso)
// ============================================================
// Separado de /api/webhook (el del agente). Nada de lo que llega aquí va al
// agente: solo estados de envío, bajas y metadatos. Ver
// lib/outbound/webhook-events.ts.
//
// Autenticación: Kapso firma el cuerpo crudo con HMAC-SHA256 (hex) usando el
// secret_key del webhook, en X-Webhook-Signature. El secreto es el del canal
// (tenant_outbound_channels.webhook_secret), que se halla por el
// phone_number_id del payload; el del sandbox va en una variable de entorno.
// Deduplicación: X-Idempotency-Key (igual en todos los reintentos de una
// entrega), no el message.id.

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new NextResponse("Bad Request", { status: 400 });
  }

  const phoneNumberId = phoneNumberIdOf(body);
  let tenantId: string | null = null;
  let secret: string | null = null;
  try {
    if (phoneNumberId) {
      const channel = await loadChannelByPhoneId(phoneNumberId);
      if (channel) {
        tenantId = channel.tenant_id;
        secret = channel.webhook_secret;
      } else {
        const sandbox = sandboxConfig();
        if (sandbox.phoneId && phoneNumberId === sandbox.phoneId) secret = sandbox.webhookSecret;
      }
    }
  } catch (err) {
    // Supabase caído: 500 para que Kapso reintente.
    console.error("[kapso-outbound] no se pudo leer el canal", safeError(err));
    return new NextResponse("Error", { status: 500 });
  }

  if (!verifyHmacHexSignature(rawBody, req.headers.get("x-webhook-signature"), secret)) {
    console.warn("[kapso-outbound] firma inválida, ausente o número desconocido");
    return new NextResponse("Forbidden", { status: 403 });
  }

  const idempotencyKey = req.headers.get("x-idempotency-key")?.trim();
  const kv = getKv();
  if (idempotencyKey && kv) {
    try {
      const first = await kv.setNx(`wa:out:wh:${idempotencyKey}`, "1", IDEMPOTENCY_TTL_SECONDS);
      if (!first) return NextResponse.json({ ok: true, duplicate: true });
    } catch (err) {
      // Las actualizaciones son idempotentes: sin Redis seguimos.
      console.error("[kapso-outbound] dedupe falló, sigo", safeError(err));
    }
  }

  const deliveries = parseKapsoDeliveries(body, req.headers.get("x-webhook-event"));
  // Kapso espera 200 en < 10 s; el aviso de un fallo (HubSpot + WhatsApp) puede tardar más.
  waitUntil(
    handleKapsoDeliveries(deliveries, webhookDeps(tenantId)).catch((err) =>
      console.error("[kapso-outbound] error", safeError(err))
    )
  );
  return NextResponse.json({ ok: true, events: deliveries.length });
}

export const maxDuration = 60;
export const dynamic = "force-dynamic";
