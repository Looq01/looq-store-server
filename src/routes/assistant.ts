/** Assistant endpoints: shopper (public) + admin (admin only) + the MCP stub. */
import type { AdminAssistantRequest, ShopperAssistantRequest } from "../contract/index.js";
import { adminRequestSchema, shopperRequestSchema } from "../contract/assistant.schemas.js";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { json } from "../http/respond.js";
import { runShopperAssistant } from "../ai/shopper.js";
import { runAdminAssistant } from "../ai/admin.js";
import { registerMcp } from "../mcp/index.js";

const NO_STORE = { "cache-control": "no-store" };

async function shopper(c: Ctx): Promise<Response> {
  // per IP + tenant, on top of the router's per-IP limit (a shared NAT shouldn't be able to burn one store's AI budget)
  await rateLimit(c.svc, "assistant-t", `${c.tenant.id}:${c.ip}`, 20, 60).catch((e) => { if ((e as any)?.status === 429) throw e; });
  const body = await c.body(shopperRequestSchema, 8 * 1024);
  const res = await runShopperAssistant(c.svc, c.tenant, body as unknown as ShopperAssistantRequest);
  return json(res, 200, NO_STORE);
}

async function admin(c: Ctx): Promise<Response> {
  const body = await c.body(adminRequestSchema, 64 * 1024);
  const res = await runAdminAssistant(c.svc, c.tenant, body as unknown as AdminAssistantRequest);
  return json(res, 200, NO_STORE);
}

export function register(r: Router): void {
  const pub = { access: "public" as const, maxBody: 8 * 1024, rate: { limit: 30, windowSec: 60, name: "assistant" } };
  r.post("/api/assistant", shopper, pub);
  r.post("/store/assistant", shopper, pub);
  const adm = { access: "admin" as const, maxBody: 64 * 1024, rate: { limit: 30, windowSec: 60, name: "admin-assistant" } };
  r.post("/api/admin/assistant", admin, adm);
  r.post("/admin/assistant", admin, adm);
  registerMcp(r);
}
