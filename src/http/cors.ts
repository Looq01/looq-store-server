import type { Env } from "../env.js";
import { listOf } from "../env.js";

/**
 * Exact-match allowlist (CORS_ORIGINS, comma separated). "*" is never honoured: responses carry credentials.
 * With no allowlist only http(s)://localhost / 127.0.0.1 is accepted, and only when NODE_ENV=development.
 */
export function originAllowed(env: Env, origin: string): boolean {
  const list = listOf(env.CORS_ORIGINS);
  if (list.length) return list.includes(origin);
  return env.NODE_ENV === "development" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
