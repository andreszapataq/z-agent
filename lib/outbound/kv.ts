import { Redis } from "@upstash/redis";
import { safeError } from "../safe-error";

// ============================================================
// Almacén clave-valor (Upstash Redis) para el canal de salida
// ============================================================
// Se usa para: locks por tarea (seguimientos), vistas previas de visita
// virtual (TTL 30 min) y deduplicación del webhook por X-Idempotency-Key.
// Interfaz mínima para poder reemplazarla por un mapa en memoria en los tests.

export type KvStore = {
  // SET NX con TTL. true si la clave no existía (la tomamos nosotros).
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<string | null>;
  // Lee y borra en una sola operación (atómica en Redis).
  getDel(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
};

let cached: KvStore | null | undefined;

// null si Upstash no está configurado. Cada flujo decide qué hacer sin él:
// la visita virtual se niega (fail-closed); los seguimientos siguen con el
// reclamo atómico en Supabase.
export function getKv(): KvStore | null {
  if (cached !== undefined) return cached;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return (cached = null);
  const redis = new Redis({ url, token });
  cached = {
    async setNx(key, value, ttl) {
      return (await redis.set(key, value, { nx: true, ex: ttl })) === "OK";
    },
    async set(key, value, ttl) {
      await redis.set(key, value, { ex: ttl });
    },
    async get(key) {
      const v = await redis.get<string>(key);
      return v == null ? null : typeof v === "string" ? v : JSON.stringify(v);
    },
    async getDel(key) {
      const v = await redis.getdel<string>(key);
      return v == null ? null : typeof v === "string" ? v : JSON.stringify(v);
    },
    async del(key) {
      await redis.del(key);
    },
  };
  return cached;
}

// Variante en memoria (tests y desarrollo local sin Upstash).
export function memoryKv(): KvStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async setNx(key, value) {
      if (data.has(key)) return false;
      data.set(key, value);
      return true;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async get(key) {
      return data.get(key) ?? null;
    },
    async getDel(key) {
      const v = data.get(key) ?? null;
      data.delete(key);
      return v;
    },
    async del(key) {
      data.delete(key);
    },
  };
}

// Lock best-effort: si Redis falla, se registra y se sigue (el reclamo en
// Supabase es la garantía principal contra el doble envío).
export async function tryLock(kv: KvStore | null, key: string, ttlSeconds: number): Promise<boolean> {
  if (!kv) return true;
  try {
    return await kv.setNx(key, "1", ttlSeconds);
  } catch (e) {
    console.error("[kv] lock falló, sigo con el reclamo en Supabase", safeError(e));
    return true;
  }
}
