import { NextRequest, NextResponse } from "next/server";
import { isAuthenticated } from "@/lib/admin-auth";
import { getTenant } from "@/lib/tenants";
import { createAdminClient } from "@/lib/supabase";
import { outboundChannelSchema } from "@/lib/schemas";
import { CHANNEL_TOKEN_FIELDS, dropUnchangedFields, maskFields } from "@/lib/tenant-secrets";
import { normalizeChannel } from "@/lib/outbound/store";
import { getOutboundMode } from "@/lib/outbound/mode";
import { safeError } from "@/lib/safe-error";

export const maxDuration = 30;

// Canal de salida del tenant (WhatsApp del comercial por Kapso). La API key y
// el secreto del webhook salen enmascarados; al guardar, solo se sobrescriben
// si llega un valor nuevo (vacío o enmascarado = se conserva).

async function readChannel(id: string) {
  const { data, error } = await createAdminClient()
    .from("tenant_outbound_channels")
    .select("*")
    .eq("tenant_id", id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAuthenticated(req)) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const { id } = await params;
  try {
    const row = await readChannel(id);
    return NextResponse.json({
      mode: getOutboundMode(),
      channel: row ? maskFields(normalizeChannel(row), CHANNEL_TOKEN_FIELDS) : null,
    });
  } catch (err) {
    console.error("[admin/outbound-channel GET]", safeError(err));
    return NextResponse.json({ error: "Error leyendo el canal" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAuthenticated(req)) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const { id } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  const parsed = outboundChannelSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Datos inválidos", issues: parsed.error.flatten() }, { status: 400 });
  }

  try {
    if (!(await getTenant(id))) return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    const current = await readChannel(id);
    const data = dropUnchangedFields(parsed.data, current, CHANNEL_TOKEN_FIELDS);
    const { data: saved, error } = await createAdminClient()
      .from("tenant_outbound_channels")
      .upsert({ ...data, tenant_id: id, provider: "kapso" }, { onConflict: "tenant_id" })
      .select("*")
      .single();
    if (error) throw error;
    return NextResponse.json({ mode: getOutboundMode(), channel: maskFields(normalizeChannel(saved), CHANNEL_TOKEN_FIELDS) });
  } catch (err) {
    console.error("[admin/outbound-channel PUT]", safeError(err));
    return NextResponse.json({ error: "Error guardando el canal" }, { status: 500 });
  }
}
