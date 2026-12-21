/** Source registry + best-effort write-back helpers used by commerce (orders, status, stock). */
import type { Order, OrderStatus } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { demoSource } from "./demo.js";
import { filesSource } from "./files.js";
import { gsheetSource } from "./gsheet.js";
import { medusaSource } from "./medusa.js";
import type { CatalogSource, MirrorStockDelta } from "./types.js";

export * from "./types.js";
export { ORDER_TABS, ensureOrderTabs, parseSheetUrl, serviceAccountEmail } from "./gsheet.js";
export { fetchMedusaProducts } from "./medusa.js";

const csv = filesSource("csv");
const excel = filesSource("excel");

export function sourceFor(tenant: Tenant): CatalogSource {
  switch (tenant.config.source.kind) {
    case "gsheet": return gsheetSource;
    case "csv": return csv;
    case "excel": return excel;
    case "medusa": return medusaSource;
    default: return demoSource;
  }
}

/** Source mirroring is best effort: a failure never blocks checkout; the order stays `mirrored = 0` in the DB for retry. Returns true when written or when this source has nothing to mirror. */
async function guarded(svc: Services, label: string, fn: (() => Promise<void>) | undefined): Promise<boolean> {
  if (!fn) return true; // nothing to mirror for this source (orders live in the DB)
  try { await fn(); return true; } catch (e) {
    console.error(`[mirror:${label}]`, e instanceof Error ? e.message : e);
    return false;
  }
}
export async function mirrorOrder(svc: Services, tenant: Tenant, order: Order): Promise<boolean> {
  const s = sourceFor(tenant);
  return guarded(svc, "order", s.mirrorOrder && (() => s.mirrorOrder!(svc, tenant, order)));
}
export async function mirrorStatus(svc: Services, tenant: Tenant, orderId: string, status: OrderStatus): Promise<boolean> {
  const s = sourceFor(tenant);
  return guarded(svc, "status", s.mirrorStatus && (() => s.mirrorStatus!(svc, tenant, orderId, status)));
}
export async function mirrorStockDelta(svc: Services, tenant: Tenant, d: MirrorStockDelta): Promise<boolean> {
  const s = sourceFor(tenant);
  return guarded(svc, "stock", s.mirrorStockDelta && (() => s.mirrorStockDelta!(svc, tenant, d)));
}
