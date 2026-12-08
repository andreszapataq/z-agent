// ============================================================
// Calendario de los seguimientos automáticos
// ============================================================
// Todo en hora de Bogotá (UTC-5 sin horario de verano, así que -05:00 es fijo).
// Regla del tenant piloto: ningún seguimiento sale en domingo ni en festivo
// de Colombia. La tarea que vencería ese día pasa al siguiente día de envío
// (la corrida del domingo fecha la tarea el lunes; la del 25-dic, el 26; la de
// un lunes festivo, el martes).
// Los sábados sí son día de envío.

import { isColombianHoliday } from "./holidays-co";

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

// ¿Hoy (en Bogotá) no salen seguimientos? Domingo o festivo.
export function isNoSendDay(now: Date = new Date()): boolean {
  return isSundayInBogota(now) || isColombianHoliday(bogotaDate(now));
}

// Motivo legible para las respuestas del cron; null si hoy es día de envío.
export function noSendReason(now: Date = new Date()): string | null {
  if (isSundayInBogota(now)) return "domingo";
  if (isColombianHoliday(bogotaDate(now))) return "festivo";
  return null;
}

export function addDays(date: string, days: number): string {
  return new Date(new Date(`${date}T12:00:00-05:00`).getTime() + days * DAY_MS).toLocaleDateString("en-CA", {
    timeZone: "America/Bogota",
  });
}

// Día (YYYY-MM-DD) en que vence el seguimiento creado por la corrida de `now`.
// Hoy si es día de envío; si no, el siguiente que lo sea.
export function followupDueDate(now: Date = new Date()): string {
  let day = bogotaDate(now);
  for (let i = 0; i < 7 && isNoSendDate(day); i++) day = addDays(day, 1);
  return day;
}

function isNoSendDate(date: string): boolean {
  return new Date(`${date}T12:00:00-05:00`).getUTCDay() === 0 || isColombianHoliday(date);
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
