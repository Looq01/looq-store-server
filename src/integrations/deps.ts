/**
 * The ONLY file of the integrations module that touches commerce / ai / catalog.
 * Modules are imported lazily so the app still boots (and webhook auth, linking, relay keep working)
 * while one of them is unavailable; a missing module surfaces as an error at the call site, which the bot reports politely.
 * Signatures follow docs/internal-interfaces.md exactly.
 */
import type { AdminAssistantRequest, AdminAssistantResponse, Order, OrderStatus } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";

export const getOrder = async (svc: Services, t: Tenant, idOrNumber: string): Promise<Order | null> =>
  (await import("../commerce/orders.js")).getOrder(svc, t, idOrNumber);
export const listOrders = async (svc: Services, t: Tenant, o: { status?: OrderStatus; limit?: number; offset?: number; since?: string }): Promise<{ items: Order[]; total: number }> =>
  (await import("../commerce/orders.js")).listOrders(svc, t, o);
export const updateOrderStatus = async (svc: Services, t: Tenant, id: string, status: OrderStatus, actor: string): Promise<Order> =>
  (await import("../commerce/orders.js")).updateOrderStatus(svc, t, id, status, actor);
export const orderStats = async (svc: Services, t: Tenant, o: { sinceDays: number }): Promise<{ orders: number; revenue: number; pending: number; byDay: { day: string; orders: number; revenue: number }[] }> =>
  (await import("../commerce/orders.js")).orderStats(svc, t, o);
export const adjustStock = async (svc: Services, t: Tenant, productId: string, variantId: string, o: { delta?: number; set?: number }, reason: string, actor: string): Promise<{ stock: number | null }> =>
  (await import("../commerce/stock.js")).adjustStock(svc, t, productId, variantId, o, reason, actor);
export const lowStock = async (svc: Services, t: Tenant, threshold: number): Promise<{ productId: string; title: string; variantId: string; stock: number }[]> =>
  (await import("../commerce/stock.js")).lowStock(svc, t, threshold);
export const runAdminAssistant = async (svc: Services, t: Tenant, req: AdminAssistantRequest): Promise<AdminAssistantResponse> =>
  (await import("../ai/admin.js")).runAdminAssistant(svc, t, req);

export interface CatalogStatus { live: boolean; stale: boolean; error?: string; products: number; fetchedAt: string; sourceLabel: string }
/** Forces a catalogue refresh and reports its health (used by /sync). */
export async function refreshCatalog(svc: Services, t: Tenant): Promise<CatalogStatus> {
  const s = await (await import("../catalog/service.js")).getCatalog(svc, t, { force: true });
  return { live: s.live, stale: s.stale, error: s.error, products: s.products.length, fetchedAt: s.fetchedAt, sourceLabel: s.sourceLabel };
}
