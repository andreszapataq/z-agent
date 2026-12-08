// ============================================================
// Festivos de Colombia (para no enviar seguimientos en festivo)
// ============================================================
// Ley 51 de 1983 ("Ley Emiliani"): unos festivos son fijos, otros se corren
// al lunes siguiente y otros dependen de la Pascua. Fechas en YYYY-MM-DD.

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const plusDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

// Lunes siguiente (o el mismo día si ya es lunes).
function toMonday(d: Date): Date {
  const wd = d.getUTCDay(); // 0 = domingo
  return wd === 1 ? d : plusDays(d, (8 - wd) % 7);
}

// Domingo de Pascua (algoritmo anónimo gregoriano).
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

const cache = new Map<number, Set<string>>();

export function colombianHolidays(year: number): Set<string> {
  const hit = cache.get(year);
  if (hit) return hit;
  const easter = easterSunday(year);
  const days = [
    // Fijos
    utc(year, 1, 1), // Año Nuevo
    utc(year, 5, 1), // Día del Trabajo
    utc(year, 7, 20), // Independencia
    utc(year, 8, 7), // Batalla de Boyacá
    utc(year, 12, 8), // Inmaculada Concepción
    utc(year, 12, 25), // Navidad
    // Se corren al lunes
    toMonday(utc(year, 1, 6)), // Reyes Magos
    toMonday(utc(year, 3, 19)), // San José
    toMonday(utc(year, 6, 29)), // San Pedro y San Pablo
    toMonday(utc(year, 8, 15)), // Asunción
    toMonday(utc(year, 10, 12)), // Día de la Raza
    toMonday(utc(year, 11, 1)), // Todos los Santos
    toMonday(utc(year, 11, 11)), // Independencia de Cartagena
    // Según la Pascua
    plusDays(easter, -3), // Jueves Santo
    plusDays(easter, -2), // Viernes Santo
    plusDays(easter, 43), // Ascensión (lunes)
    plusDays(easter, 64), // Corpus Christi (lunes)
    plusDays(easter, 71), // Sagrado Corazón (lunes)
  ];
  const set = new Set(days.map(iso));
  cache.set(year, set);
  return set;
}

export function isColombianHoliday(date: string): boolean {
  return colombianHolidays(Number(date.slice(0, 4))).has(date);
}
