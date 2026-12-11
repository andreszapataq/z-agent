// ============================================================
// Quién puede hablar con el agente
// ============================================================
// Cada tenant tiene un número principal (`owner_number`, el que por defecto
// recibe el resumen diario; ver notificationRecipients) y una lista de números adicionales autorizados
// (`authorized_numbers`), p.ej. quien administra el agente para hacer pruebas
// o un asistente comercial. Todos los números van en formato E.164 sin "+".
// Cada número tiene su propia memoria de conversación (se guarda por teléfono).

export function digitsOnly(n: string | null | undefined): string {
  return String(n || "").replace(/\D/g, "");
}

export function isAuthorizedSender(
  tenant: { owner_number: string | null; authorized_numbers?: string[] | null },
  from: string | null | undefined
): boolean {
  const sender = digitsOnly(from);
  if (!sender) return false;
  const allowed = [tenant.owner_number, ...(tenant.authorized_numbers || [])]
    .map(digitsOnly)
    .filter(Boolean);
  return allowed.includes(sender);
}

// Quiénes reciben el resumen diario y los avisos: `notification_numbers`, o
// solo el principal si está vacía. Un número que no puede hablar con el agente
// se descarta: recibiría datos de clientes y no podría responder.
export function notificationRecipients(tenant: {
  owner_number: string | null;
  authorized_numbers?: string[] | null;
  notification_numbers?: string[] | null;
}): string[] {
  const listed = Array.from(new Set((tenant.notification_numbers || []).map(digitsOnly))).filter((n) => isAuthorizedSender(tenant, n));
  if (listed.length > 0) return listed;
  const owner = digitsOnly(tenant.owner_number);
  return owner ? [owner] : [];
}

// Convierte el texto del panel ("57300…, 57311…") en una lista limpia.
export function parseNumberList(text: string): string[] {
  return Array.from(
    new Set(
      String(text || "")
        .split(/[,;\n]+/)
        .map(digitsOnly)
        .filter(Boolean)
    )
  );
}
