import type { Router } from "../http/router.js";
import { json } from "../http/respond.js";

export function register(r: Router): void {
  r.get("/api/health", async (c) => {
    const out: Record<string, string> = { api: "ok" };
    try { await c.svc.db.first("SELECT 1 AS ok"); out.database = "ok"; } catch { out.database = "down"; }
    try { await c.svc.kv.get("health"); out.cache = "ok"; } catch { out.cache = "down"; }
    const ok = out.database === "ok";
    return json({ ok, status: ok ? (out.cache === "ok" ? "ok" : "degraded") : "down", checks: out }, ok ? 200 : 503);
  }, { noTenant: true, rate: { limit: 120, windowSec: 60, name: "health" } });
}
