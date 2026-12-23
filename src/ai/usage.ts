/** Per-tenant daily request cap for LLM calls (cost guard). Counters live in the ai_usage table (one upsert per call):
 * D1 allows 100,000 writes a day on the free plan, KV only 1,000. */
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";

export type AiKind = "shopper" | "admin";
const DEFAULTS: Record<AiKind, number> = { shopper: 500, admin: 200 };

export function dailyLimit(svc: Services, kind: AiKind): number {
  const raw = Number((svc.env as unknown as Record<string, string | undefined>).AI_DAILY_LIMIT);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(kind === "admin" ? Math.max(1, raw / 2) : raw);
  return DEFAULTS[kind];
}

/** Counts one LLM call. Returns ok=false once the tenant's cap for today is reached. Fails open on database errors (cap is only a cost guard). */
export async function consumeAiBudget(svc: Services, tenant: Tenant, kind: AiKind): Promise<{ ok: boolean; used: number; limit: number }> {
  const limit = dailyLimit(svc, kind);
  const day = new Date().toISOString().slice(0, 10);
  try {
    const row = await svc.db.first<{ n: number }>("SELECT n FROM ai_usage WHERE tenant_id = ? AND kind = ? AND day = ?", tenant.id, kind, day);
    const used = Number(row?.n ?? 0);
    if (used >= limit) return { ok: false, used, limit };
    await svc.db.run("INSERT INTO ai_usage (tenant_id, kind, day, n) VALUES (?, ?, ?, 1) ON CONFLICT (tenant_id, kind, day) DO UPDATE SET n = n + 1", tenant.id, kind, day);
    return { ok: true, used: used + 1, limit };
  } catch (e) {
    console.error("[ai:usage]", e instanceof Error ? e.message : e);
    return { ok: true, used: 0, limit };
  }
}
