// ============================================================
// Calendario de los seguimientos automáticos
// ============================================================
// Todo en hora de Bogotá (UTC-5 sin horario de verano, así que -05:00 es fijo).
// Regla del tenant piloto: ningún seguimiento sale en domingo. La tarea que
// vencería el domingo (propuesta enviada el sábado) pasa al lunes; los demás
// días no cambian (viernes → sábado, domingo → lunes).

const DAY_MS = 24 * 60 * 60 * 1000;
// Hora de vencimiento de la tarea de seguimiento en HubSpot (hora Bogotá).
export const FOLLOWUP_TASK_TIME = "09:00";
// El cron send-followups corre a las 15:00 UTC = 10:00 Bogotá (vercel.json),
// una hora después de que vence la tarea y dos después del resumen diario,
// para que el comercial alcance a cancelar alguno.
export const FOLLOWUP_SEND_LABEL = "10 a. m.";
// Un seguimiento que lleva más de esto vencido no se envía (p. ej. si el cron
// estuvo caído): queda skipped "stale" y la tarea sigue abierta.
export const FOLLOWUP_STALE_HOURS = 72;

export function bogotaDate(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

// 0 = domingo … 6 = sábado, en Bogotá.
export function bogotaWeekday(now: Date = new Date()): number {
  return new Date(`${bogotaDate(now)}T12:00:00-05:00`).getUTCDay();
}

export function isSundayInBogota(now: Date = new Date()): boolean {
  return bogotaWeekday(now) === 0;
}

export function addDays(date: string, days: number): string {
  return new Date(new Date(`${date}T12:00:00-05:00`).getTime() + days * DAY_MS).toLocaleDateString("en-CA", {
    timeZone: "America/Bogota",
  });
}

// Día (YYYY-MM-DD) en que vence el seguimiento creado por la corrida de `now`.
export function followupDueDate(now: Date = new Date()): string {
  const today = bogotaDate(now);
  return isSundayInBogota(now) ? addDays(today, 1) : today;
}

// Instante (ISO) de vencimiento: el día dado a las 09:00 Bogotá.
export function followupDueAt(date: string): string {
  return new Date(`${date}T${FOLLOWUP_TASK_TIME}:00-05:00`).toISOString();
}

export function isStale(dueAt: string, now: Date = new Date()): boolean {
  return now.getTime() - new Date(dueAt).getTime() > FOLLOWUP_STALE_HOURS * 60 * 60 * 1000;
}

// Fin del día de hoy en Bogotá (para "los que salen hoy").
export function endOfBogotaDay(now: Date = new Date()): string {
  return new Date(`${bogotaDate(now)}T23:59:59-05:00`).toISOString();
}
