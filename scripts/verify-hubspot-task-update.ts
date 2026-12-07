// ============================================================
// Verifica que la clave de HubSpot del tenant puede ACTUALIZAR una tarea
// ============================================================
// El seguimiento automático marca la tarea COMPLETED después de enviar el
// WhatsApp (y la reabre si Meta reporta un fallo). Este script lo prueba sobre
// UNA TAREA DE PRUEBA: lee su estado, lo cambia (COMPLETED ↔ NOT_STARTED),
// comprueba el cambio y la deja como estaba.
//
// Uso (desde la raíz del repo, con las variables de Supabase en .env.local):
//   node --env-file=.env.local --import tsx scripts/verify-hubspot-task-update.ts <tenant-id> <task-id>
//
// Nunca imprime el token. Si HubSpot responde 403, muestra los permisos que
// faltan y termina con código 2.

import { getTenant } from "../lib/tenants";
import { HubSpotOutboundClient, HubSpotScopeError } from "../lib/outbound/hubspot-client";
import { safeError } from "../lib/safe-error";

async function main() {
  const [tenantId, taskId] = process.argv.slice(2);
  if (!tenantId || !taskId) {
    console.error("Uso: node --env-file=.env.local --import tsx scripts/verify-hubspot-task-update.ts <tenant-id> <task-id>");
    process.exit(1);
  }
  const tenant = await getTenant(tenantId);
  if (!tenant?.hubspot_token) {
    console.error(`El tenant "${tenantId}" no existe o no tiene token de HubSpot.`);
    process.exit(1);
  }
  const hs = HubSpotOutboundClient.fromToken(tenant.hubspot_token);

  const before = await hs.getTask(taskId);
  if (!before) {
    console.error(`La tarea ${taskId} no existe (404).`);
    process.exit(1);
  }
  console.log(`Tarea ${before.id} · estado actual: ${before.status} · asunto: ${(before.subject || "").slice(0, 60)}`);

  const target = before.status === "COMPLETED" ? "NOT_STARTED" : "COMPLETED";
  console.log(`1) PATCH hs_task_status → ${target}`);
  await hs.setTaskStatus(taskId, target);

  const changed = await hs.getTask(taskId);
  console.log(`2) Estado leído después del PATCH: ${changed?.status}`);
  if (changed?.status !== target) {
    console.error("   ✗ HubSpot aceptó el PATCH pero el estado no cambió.");
    process.exitCode = 3;
  }

  console.log(`3) Restaurando el estado original (${before.status})`);
  await hs.setTaskStatus(taskId, before.status);
  const restored = await hs.getTask(taskId);
  console.log(`   Estado final: ${restored?.status}`);

  if (changed?.status === target && restored?.status === before.status) {
    console.log("✓ La clave puede actualizar tareas (hs_task_status). El flujo de seguimientos puede completarlas y reabrirlas.");
  }
}

main().catch((err) => {
  if (err instanceof HubSpotScopeError) {
    console.error(`✗ ${err.message}`);
    console.error(
      err.missingScopes.length
        ? `  Agrega a la clave de servicio de HubSpot: ${err.missingScopes.join(", ")}`
        : "  HubSpot no indicó el permiso; prueba agregando crm.objects.tasks.write (y crm.objects.tasks.read)."
    );
    process.exit(2);
  }
  console.error("✗ Error:", safeError(err));
  process.exit(1);
});
