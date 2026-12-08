import { NextRequest, NextResponse } from "next/server";
import { getTenant } from "@/lib/tenants";
import { safeError, type HttpErrorLike } from "@/lib/safe-error";
import { getOutboundMode } from "@/lib/outbound/mode";
import { noSendReason } from "@/lib/outbound/schedule";
import { listFollowupChannels } from "@/lib/outbound/store";
import { runFollowupsForTenant, type RunSummary } from "@/lib/outbound/followups";
import { followupDeps } from "@/lib/outbound/runtime";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// Seguimientos automáticos de propuesta (flujo 1). Vercel Cron lo llama a las
// 15:00 UTC (10 a. m. Bogotá), una hora después de que vence la tarea y dos
// después del resumen diario, para dejar tiempo de cancelar. También se puede
// llamar a mano con el mismo Bearer, opcionalmente con ?tenant=<id>.
// Domingos y festivos no envía nada (las tareas ya se fechan al siguiente día
// de envío; si quedó alguna pendiente, sale el próximo día hábil).
export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const mode = getOutboundMode();
  if (mode === "off") return NextResponse.json({ ok: true, mode, skipped: "WA_OUTBOUND_MODE=off" });
  const noSend = noSendReason();
  if (noSend) return NextResponse.json({ ok: true, mode, skipped: noSend });

  const only = new URL(req.url).searchParams.get("tenant");
  // Margen para responder antes del límite de 60 s; lo pendiente queda scheduled.
  const deadline = Date.now() + 45_000;

  try {
    const channels = (await listFollowupChannels()).filter((c) => !only || c.tenant_id === only);
    const results: Array<RunSummary | { tenant: string; skipped: string }> = [];
    for (const channel of channels) {
      const tenant = await getTenant(channel.tenant_id);
      if (!tenant || tenant.status !== "active") {
        results.push({ tenant: channel.tenant_id, skipped: "tenant inactivo" });
        continue;
      }
      const deps = followupDeps(tenant);
      if (!deps) {
        results.push({ tenant: channel.tenant_id, skipped: "sin HubSpot" });
        continue;
      }
      results.push(await runFollowupsForTenant(channel, deps, { deadline }));
    }
    return NextResponse.json({ ok: true, mode, results });
  } catch (err) {
    console.error("[cron/send-followups] error", safeError(err));
    return NextResponse.json({ error: (err as HttpErrorLike)?.message || "error" }, { status: 500 });
  }
}
