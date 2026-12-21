import type { Services } from "../services.js";

/** Per-tenant JSON documents (storefront config, ads config, auth config, mapping versions, …). */
export async function getDoc<T>(svc: Services, tenantId: string, key: string, fallback: T): Promise<T> {
  const r = await svc.db.first<{ value_json: string }>("SELECT value_json FROM docs WHERE tenant_id = ? AND key = ?", tenantId, key);
  if (!r) return fallback;
  try { return JSON.parse(r.value_json) as T; } catch { return fallback; }
}
export async function putDoc(svc: Services, tenantId: string, key: string, value: unknown): Promise<void> {
  await svc.db.run(
    "INSERT INTO docs (tenant_id, key, value_json, updated_at) VALUES (?,?,?,?) ON CONFLICT(tenant_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    tenantId, key, JSON.stringify(value), new Date().toISOString());
}
export async function delDoc(svc: Services, tenantId: string, key: string): Promise<void> {
  await svc.db.run("DELETE FROM docs WHERE tenant_id = ? AND key = ?", tenantId, key);
}
