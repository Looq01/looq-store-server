/** Per-tenant daily request cap for LLM calls (cost guard). Counters live in kv with a TTL; no table needed. */
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";

export type AiKind = "shopper" | "admin";
const DEFAULTS: Record<AiKind, number> = { shopper: 500, admin: 200 };

export function dailyLimit(svc: Services, kind: AiKind): number {
  const raw = Number((svc.env as unknown as Record<string, string | undefined>).AI_DAILY_LIMIT);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(kind === "admin" ? Math.max(1, raw / 2) : raw);
  return DEFAULTS[kind];
}

/** Counts one LLM call. Returns ok=false once the tenant's cap for today is reached. Fails open on kv errors (cap is only a cost guard). */
export async function consumeAiBudget(svc: Services, tenant: Tenant, kind: AiKind): Promise<{ ok: boolean; used: number; limit: number }> {
  const limit = dailyLimit(svc, kind);
  const day = new Date().toISOString().slice(0, 10);
  const key = `ai:day:${tenant.id}:${kind}:${day}`;
  try {
    const used = Number((await svc.kv.get(key)) ?? 0);
    if (used >= limit) return { ok: false, used, limit };
    await svc.kv.put(key, String(used + 1), 90_000);
    return { ok: true, used: used + 1, limit };
  } catch (e) {
    console.error("[ai:usage]", e instanceof Error ? e.message : e);
    return { ok: true, used: 0, limit };
  }
}
