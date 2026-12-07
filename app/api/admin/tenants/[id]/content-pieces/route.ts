import { NextRequest, NextResponse } from "next/server";
import { isAuthenticated } from "@/lib/admin-auth";
import { pieceRepo } from "@/lib/outbound/store";
import { safeError } from "@/lib/safe-error";

export const maxDuration = 30;

// Catálogo de piezas de la visita virtual (solo lectura desde el panel; las
// piezas se cargan en Supabase).
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAuthenticated(req)) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const { id } = await params;
  try {
    return NextResponse.json({ pieces: await pieceRepo.listAll(id) });
  } catch (err) {
    console.error("[admin/content-pieces GET]", safeError(err));
    return NextResponse.json({ error: "Error leyendo las piezas" }, { status: 500 });
  }
}
