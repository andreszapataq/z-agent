// ============================================================
// Backfill de wa_followups desde las tareas de seguimiento abiertas
// ============================================================
// Registra en wa_followups las tareas "Enviar WhatsApp de seguimiento a …"
// que están NOT_STARTED y vencen en el futuro, creadas antes de que existiera
// el envío automático. Solo LEE HubSpot; escribe únicamente en Supabase, y
// solo con --apply (por defecto muestra lo que haría).
//
// Uso (desde la raíz del repo, con las variables de Supabase en .env.local):
//   node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id>           # simulación
//   node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id> --apply   # inserta
//
// Una tarea ya registrada no se duplica (única por tenant + tarea).

import { getTenant } from "../lib/tenants";
import { HubSpotOutboundClient } from "../lib/outbound/hubspot-client";
import { firstNameOf, maskPhone, pickWhatsAppMobile } from "../lib/outbound/recipients";
import { followupRepo, loadOutboundChannel } from "../lib/outbound/store";
import { safeError } from "../lib/safe-error";

// Mismo prefijo que arma lib/hubspot-poll.ts al crear la tarea.
const SUBJECT_PREFIX = "Enviar WhatsApp de seguimiento a ";

async function main() {
  const args = process.argv.slice(2);
  const tenantId = args.find((a) => !a.startsWith("--"));
  const apply = args.includes("--apply");
  if (!tenantId) {
    console.error("Uso: node --env-file=.env.local --import tsx scripts/backfill-followups.ts <tenant-id> [--apply]");
    process.exit(1);
  }
  const tenant = await getTenant(tenantId);
  if (!tenant?.hubspot_token) {
    console.error(`El tenant "${tenantId}" no existe o no tiene token de HubSpot.`);
    process.exit(1);
  }
  if (!(await loadOutboundChannel(tenantId))) {
    console.warn("Aviso: el tenant aún no tiene canal de salida (tenant_outbound_channels). Las filas quedan listas para cuando lo tenga.");
  }

  const hs = HubSpotOutboundClient.fromToken(tenant.hubspot_token);
  const tasks = await hs.searchOpenTasksBySubject({ fromTs: Date.now(), subjectPrefix: SUBJECT_PREFIX });
  console.log(`${tasks.length} tarea(s) de seguimiento abiertas con vencimiento futuro.${apply ? "" : " (simulación: agrega --apply para insertar)"}`);

  let inserted = 0;
  let existing = 0;
  for (const t of tasks) {
    if (!t.dueTs) continue;
    const { contactId, dealId } = await hs.getTaskAssociations(t.id);
    const contact = contactId ? await hs.getContact(contactId) : null;
    const phone = pickWhatsAppMobile(contact?.mobile, contact?.phone);
    const row = {
      tenant_id: tenantId,
      hubspot_task_id: t.id,
      contact_id: contactId || null,
      deal_id: dealId || null,
      phone,
      first_name: firstNameOf(contact?.firstName),
      company: contact?.company || null,
      due_at: new Date(t.dueTs).toISOString(),
      source: "backfill" as const,
    };
    console.log(
      `- tarea ${t.id} · vence ${row.due_at} · contacto ${contactId || "—"} · negocio ${dealId || "—"} · celular ${maskPhone(phone) || "sin celular"}`
    );
    if (apply) {
      if (await followupRepo.insert(row)) inserted++;
      else existing++;
    }
  }
  if (apply) console.log(`Listo: ${inserted} insertada(s), ${existing} ya existían.`);
}

main().catch((err) => {
  console.error("✗ Error:", safeError(err));
  process.exit(1);
});
