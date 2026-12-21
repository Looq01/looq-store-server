/**
 * MCP STUB (streamable-HTTP style, JSON-RPC 2.0 over POST /mcp). Read-only catalogue tools + cart preparation.
 * Gated by the tenant entitlement `mcpEnabled` (default false) and a per-tenant API key. There is NO payment tool.
 * See docs/mcp.md. Not a full MCP server: no sessions, no SSE stream, no resources/prompts.
 */
import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, badRequest, forbidden, notFound, unauthorized } from "../http/errors.js";
import { json, noContent } from "../http/respond.js";
import { getCatalog } from "../catalog/service.js";
import { getDoc, putDoc } from "../storage/docs.js";
import { randomId, randomToken, safeEqual, sha256Hex } from "../crypto/index.js";
import { formatMoney } from "../contract/money.js";
import { cleanData } from "../ai/sanitize.js";
import { compact, isActive, inStock, runShopperTool, searchCatalogue } from "../ai/tools.js";
import type { Tenant } from "../tenancy/tenants.js";
import { requireFullAdmin } from "../auth/guard.js";
import { audit } from "../integrations/store.js";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const KEYS_DOC = "mcp:keys";
interface KeyRec { id: string; hash: string; label: string; createdAt: string; lastUsedAt?: string }

const hashKey = (tenant: Tenant, key: string) => sha256Hex(`lmcp:${tenant.id}:${key}`);

export const MCP_DISABLED_MESSAGE =
  "MCP access is not enabled for this store. It is included with hosted-Medusa stores and available as a paid add-on for Google-Sheet stores; ask the platform owner to enable `mcpEnabled`.";

/* ---------------------------------------------------------------- tools */
const TOOLS = [
  { name: "search_products", description: "Search the store catalogue. Read-only.", inputSchema: { type: "object", properties: { q: { type: "string" }, category: { type: "string", description: "category name or handle" }, color: { type: "string" }, minPrice: { type: "number" }, maxPrice: { type: "number" }, inStock: { type: "boolean" }, sort: { type: "string", enum: ["relevance", "newest", "price-asc", "price-desc", "discount", "popularity", "featured"] }, limit: { type: "integer", minimum: 1, maximum: 8 } }, additionalProperties: false } },
  { name: "get_product", description: "Get one product (variants, price, stock) by id or handle. Read-only.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },
  { name: "list_categories", description: "List top-level categories with one level of children. Read-only.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "get_shipping_options", description: "Shipping charges configured for this store. Read-only.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "prepare_cart", description: "Validate and price a cart (no state is stored, no order is created). The human buyer opens the returned storefront link and pays themselves.", inputSchema: { type: "object", properties: { items: { type: "array", minItems: 1, maxItems: 20, items: { type: "object", properties: { productId: { type: "string" }, variantId: { type: "string" }, qty: { type: "integer", minimum: 1, maximum: 10 } }, required: ["productId"], additionalProperties: false } }, delivery: { type: "string", enum: ["standard", "express"] } }, required: ["items"], additionalProperties: false } },
] as const;

const prepareArgs = z.object({
  items: z.array(z.object({ productId: z.string().max(120), variantId: z.string().max(120).optional(), qty: z.coerce.number().int().min(1).max(10).optional() })).min(1).max(20),
  delivery: z.enum(["standard", "express"]).optional(),
});

function storefrontUrl(c: Ctx): string | undefined {
  const t = c.svc.env.STOREFRONT_URL;
  if (t) return t.replace("{slug}", c.tenant.slug);
  return c.svc.env.BASE_DOMAIN ? `https://${c.tenant.slug}.${c.svc.env.BASE_DOMAIN}` : undefined;
}

async function callTool(c: Ctx, name: string, args: unknown): Promise<{ isError: boolean; data: unknown }> {
  const snap = await getCatalog(c.svc, c.tenant);
  if (!snap.live) return { isError: true, data: { error: "catalogue_not_live", message: "This store's catalogue is not live." } };
  const env = { tenant: c.tenant, index: snap.index };
  const cfg = c.tenant.config;
  switch (name) {
    case "search_products": case "get_product": case "list_categories": {
      const r = runShopperTool(env, name, args ?? {});
      return { isError: !r.ok, data: r.ok ? r.data : { error: "invalid_request", message: r.message } };
    }
    case "get_shipping_options":
      return { isError: false, data: { currency: cfg.currency, standard: cfg.shippingFlat, expressExtra: cfg.expressExtra, freeShippingOver: cfg.freeShippingOver } };
    case "prepare_cart": {
      const p = prepareArgs.safeParse(args ?? {});
      if (!p.success) return { isError: true, data: { error: "invalid_request", message: p.error.issues.slice(0, 3).map((i) => `${i.path.join(".")} ${i.message}`).join("; ") } };
      const lines: unknown[] = [];
      const problems: string[] = [];
      let subtotal = 0;
      for (const it of p.data.items) {
        const prod = snap.index.get(it.productId);
        if (!isActive(prod)) { problems.push(`Unknown product ${cleanData(it.productId, 40)}`); continue; }
        const v = it.variantId ? prod.variants.find((x) => x.id === it.variantId) : prod.variants.length === 1 ? prod.variants[0] : undefined;
        if (!v) { problems.push(`${cleanData(prod.title, 50)}: choose a variant (${prod.variants.slice(0, 6).map((x) => `${x.id}=${cleanData(x.label, 30)}`).join(", ")})`); continue; }
        const qty = it.qty ?? 1;
        if (v.stock !== null && v.stock < qty) { problems.push(`${cleanData(prod.title, 50)}: only ${Math.max(0, v.stock)} in stock`); continue; }
        if (v.stock === null && !inStock(prod)) { problems.push(`${cleanData(prod.title, 50)} is out of stock`); continue; }
        subtotal += v.price * qty;
        lines.push({ productId: prod.id, variantId: v.id, title: cleanData(prod.title, 100), variant: cleanData(v.label, 60), qty, unitPrice: v.price, lineTotal: Math.round(v.price * qty * 100) / 100 });
      }
      const shipping = cfg.freeShippingOver > 0 && subtotal >= cfg.freeShippingOver ? 0 : cfg.shippingFlat;
      const total = Math.round((subtotal + (lines.length ? shipping + (p.data.delivery === "express" ? cfg.expressExtra : 0) : 0)) * 100) / 100;
      return { isError: lines.length === 0, data: { currency: cfg.currency, lines, problems, subtotal, shipping: lines.length ? shipping : 0, total, totalText: formatMoney(total, cfg.currency), storeUrl: storefrontUrl(c), handoff: "Nothing was ordered. The buyer must open the store, review the cart and pay themselves." } };
    }
  }
  return { isError: true, data: { error: "unknown_tool" } };
}

/* ---------------------------------------------------------------- JSON-RPC */
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });

async function dispatch(c: Ctx, msg: any): Promise<unknown | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "Invalid Request");
  const isNote = !("id" in msg);
  const id = msg.id;
  if (isNote) return null; // notifications (e.g. notifications/initialized) need no reply
  switch (msg.method) {
    case "initialize": {
      const want = String(msg.params?.protocolVersion ?? "");
      return rpcResult(id, {
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "looq-store-mcp-stub", version: "0.1.0" },
        instructions: "Read-only catalogue tools plus prepare_cart. This server cannot pay: hand the cart to the human buyer.",
      });
    }
    case "ping": return rpcResult(id, {});
    case "tools/list": return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Unknown tool "${cleanData(name, 40)}"`);
      try {
        const r = await callTool(c, name, msg.params?.arguments);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(r.data) }], isError: r.isError });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        console.error("[mcp] tool failed", name, e instanceof Error ? e.message : e);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ error: "tool_failed" }) }], isError: true });
      }
    }
    default: return rpcError(id, -32601, "Method not found");
  }
}

async function authenticate(c: Ctx): Promise<void> {
  if (c.tenant.config.mcpEnabled !== true) throw forbidden("mcp_disabled", MCP_DISABLED_MESSAGE);
  const bearer = c.header("authorization");
  const key = c.header("x-mcp-key") ?? (bearer?.toLowerCase().startsWith("bearer ") ? bearer.slice(7).trim() : "");
  if (!key || key.length > 200) throw unauthorized("mcp_key_required", "Send the store's MCP API key in the X-MCP-Key header.");
  const h = await hashKey(c.tenant, key);
  const doc = await getDoc<{ keys: KeyRec[] }>(c.svc, c.tenant.id, KEYS_DOC, { keys: [] });
  let ok = false;
  for (const k of doc.keys) if (safeEqual(k.hash, h)) ok = true; // no early exit: constant-ish time over the key list
  if (!ok) throw unauthorized("mcp_key_invalid", "Invalid MCP API key.");
  await rateLimit(c.svc, "mcp-key", `${c.tenant.id}:${h.slice(0, 16)}`, 120, 60);
}

export async function handleMcp(c: Ctx): Promise<Response> {
  await authenticate(c);
  const text = await c.text(32 * 1024);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return json(rpcError(null, -32700, "Parse error"), 200); }
  if (Array.isArray(body)) {
    if (!body.length || body.length > 10) return json(rpcError(null, -32600, "Invalid Request"), 200);
    const out = (await Promise.all(body.map((m) => dispatch(c, m)))).filter((x) => x !== null);
    return out.length ? json(out) : noContent();
  }
  const res = await dispatch(c, body);
  return res === null ? new Response(null, { status: 202 }) : json(res);
}

/* ---------------------------------------------------------------- key management (admin) */
export function registerMcp(r: Router): void {
  r.post("/mcp", handleMcp, { noCsrf: true, maxBody: 32 * 1024, rate: { limit: 240, windowSec: 60, name: "mcp" } });
  r.post("/api/mcp", handleMcp, { noCsrf: true, maxBody: 32 * 1024, rate: { limit: 240, windowSec: 60, name: "mcp" } });

  r.get("/api/admin/mcp/keys", async (c) => {
    const doc = await getDoc<{ keys: KeyRec[] }>(c.svc, c.tenant.id, KEYS_DOC, { keys: [] });
    return json({ enabled: c.tenant.config.mcpEnabled === true, keys: doc.keys.map(({ hash: _h, ...k }) => k) });
  }, { access: "admin" });
  r.post("/api/admin/mcp/keys", async (c) => {
    const me = await requireFullAdmin(c);
    if (c.tenant.config.mcpEnabled !== true) throw forbidden("mcp_disabled", MCP_DISABLED_MESSAGE);
    const b = await c.body(z.object({ label: z.string().trim().max(60).optional() }), 1024);
    const doc = await getDoc<{ keys: KeyRec[] }>(c.svc, c.tenant.id, KEYS_DOC, { keys: [] });
    if (doc.keys.length >= 10) throw badRequest("too_many_keys", "Revoke an existing key first (max 10).");
    const key = `lmcp_${randomToken(24)}`;
    const rec: KeyRec = { id: randomId("mk"), hash: await hashKey(c.tenant, key), label: cleanData(b.label ?? "MCP key", 60), createdAt: new Date().toISOString() };
    await putDoc(c.svc, c.tenant.id, KEYS_DOC, { keys: [...doc.keys, rec] });
    await audit(c.svc, c.tenant.id, me.via === "key" ? "admin-key" : `user:${me.user.id}`, "admin", "mcp_key_created", { id: rec.id });
    return json({ id: rec.id, label: rec.label, createdAt: rec.createdAt, key, note: "Copy this key now; it is shown only once." }, 201);
  }, { access: "admin", maxBody: 1024 });
  r.del("/api/admin/mcp/keys/:id", async (c) => {
    const me = await requireFullAdmin(c);
    const doc = await getDoc<{ keys: KeyRec[] }>(c.svc, c.tenant.id, KEYS_DOC, { keys: [] });
    if (!doc.keys.some((k) => k.id === c.params.id)) throw notFound("key_not_found", "No such key");
    await putDoc(c.svc, c.tenant.id, KEYS_DOC, { keys: doc.keys.filter((k) => k.id !== c.params.id) });
    await audit(c.svc, c.tenant.id, me.via === "key" ? "admin-key" : `user:${me.user.id}`, "admin", "mcp_key_revoked", { id: c.params.id });
    return noContent();
  }, { access: "admin" });
}
export { compact, searchCatalogue };
