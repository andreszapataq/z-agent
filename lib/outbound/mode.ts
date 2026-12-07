import { digitsOnly, parseNumberList } from "../authorized";

// ============================================================
// Modo del canal de salida (WA_OUTBOUND_MODE)
// ============================================================
//   off      no se envía nada y las herramientas del canal no se ofrecen
//   dry_run  no llama a Kapso ni escribe en HubSpot: registra lo que enviaría
//   sandbox  envía TEXTO por el número sandbox de Kapso (no admite
//            plantillas), solo a WA_OUTBOUND_ALLOWLIST
//   live     envía plantillas reales; si WA_OUTBOUND_ALLOWLIST tiene
//            números, solo a esos (prueba previa al piloto)
// Cualquier valor desconocido o vacío cuenta como off.

export type OutboundMode = "off" | "dry_run" | "sandbox" | "live";

type Env = Record<string, string | undefined>;

export function getOutboundMode(env: Env = process.env): OutboundMode {
  const v = String(env.WA_OUTBOUND_MODE || "").trim().toLowerCase();
  return v === "dry_run" || v === "sandbox" || v === "live" ? v : "off";
}

// Números permitidos, en dígitos sin "+" (separados por coma, ; o salto de
// línea; los espacios dentro de un número se ignoran).
export function getAllowlist(env: Env = process.env): Set<string> {
  return new Set(parseNumberList(String(env.WA_OUTBOUND_ALLOWLIST || "")));
}

// ¿Se le puede enviar a este número en este modo? En sandbox la lista es
// obligatoria (vacía = nadie); en live solo restringe si tiene valores.
export function isAllowedRecipient(mode: OutboundMode, phone: string, allowlist: Set<string>): boolean {
  const d = digitsOnly(phone);
  if (!d) return false;
  if (mode === "sandbox") return allowlist.has(d);
  if (mode === "live") return allowlist.size === 0 || allowlist.has(d);
  return true; // dry_run: no envía nada real
}

export function sandboxConfig(env: Env = process.env): { phoneId: string | null; apiKey: string | null; webhookSecret: string | null } {
  return {
    phoneId: env.WA_OUTBOUND_SANDBOX_PHONE_ID?.trim() || null,
    apiKey: env.WA_OUTBOUND_SANDBOX_API_KEY?.trim() || null,
    webhookSecret: env.WA_OUTBOUND_SANDBOX_WEBHOOK_SECRET?.trim() || null,
  };
}
