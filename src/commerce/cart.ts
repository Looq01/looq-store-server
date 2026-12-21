/** Guest-friendly carts (cookie `ls_cart` / header `X-Cart-Id`) and server-side pricing from the catalogue snapshot. Client prices are never read. */
import type { CartLine, PricedCart, PricedLine, Product, Variant } from "../contract/index.js";
import { round2 } from "../contract/index.js";
import type { Ctx } from "../http/router.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { CatalogSnapshot } from "../catalog/service.js";
import { randomToken } from "../crypto/index.js";
import { serializeCookie } from "../http/cookies.js";
import { cookieBase } from "../auth/users.js";

export const CART_COOKIE = "ls_cart";
export const MAX_QTY_PER_LINE = 99;
export const MAX_CART_LINES = 50;
const CART_TTL_SEC = 60 * 60 * 24 * 30;
const CART_ID_RE = /^cart_[A-Za-z0-9_-]{16,64}$/;

/** Header wins over cookie (api.md). Malformed ids are treated as "no cart". */
export function cartIdOf(c: Ctx): string | null {
  const id = c.header("x-cart-id") || c.cookies[CART_COOKIE] || "";
  return CART_ID_RE.test(id) ? id : null;
}
export async function loadCart(c: Ctx): Promise<{ id: string | null; lines: CartLine[] }> {
  const id = cartIdOf(c);
  if (!id) return { id: null, lines: [] };
  const r = await c.svc.db.first<{ data_json: string }>("SELECT data_json FROM carts WHERE id = ? AND tenant_id = ?", id, c.tenant.id);
  if (!r) return { id: null, lines: [] };
  try {
    const d = JSON.parse(r.data_json) as { lines?: CartLine[] };
    const lines = (d.lines ?? []).filter((l) => l && typeof l.productId === "string" && typeof l.variantId === "string" && Number.isInteger(l.qty) && l.qty > 0).slice(0, MAX_CART_LINES);
    return { id, lines };
  } catch { return { id, lines: [] }; }
}
/** Persists the cart (creating it on first write) and (re)sets the cookie. Returns the cart id. */
export async function saveCart(c: Ctx, id: string | null, lines: CartLine[]): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const data = JSON.stringify({ lines: lines.map(({ productId, variantId, qty }) => ({ productId, variantId, qty })) });
  let cartId = id;
  if (cartId) {
    const r = await c.svc.db.run("UPDATE carts SET data_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?", data, now, cartId, c.tenant.id);
    if (r.changes !== 1) cartId = null;
  }
  if (!cartId) {
    cartId = `cart_${randomToken(18)}`;
    await c.svc.db.run("INSERT INTO carts (id, tenant_id, data_json, updated_at) VALUES (?,?,?,?)", cartId, c.tenant.id, data, now);
    if (Math.random() < 0.01) await c.svc.db.run("DELETE FROM carts WHERE updated_at < ?", now - CART_TTL_SEC * 2).catch(() => {});
  }
  const b = cookieBase(c.svc);
  c.addHeader("Set-Cookie", serializeCookie(CART_COOKIE, cartId, { ...b, httpOnly: true, maxAge: CART_TTL_SEC }));
  return cartId;
}

/* ------------------------------ pricing ------------------------------ */
export interface Resolved { product: Product; variant: Variant; qty: number }

export function shippingFor(tenant: Tenant, subtotal: number, delivery: "standard" | "express" = "standard"): number {
  const cfg = tenant.config;
  if (subtotal <= 0) return 0;
  const base = cfg.freeShippingOver > 0 && subtotal >= cfg.freeShippingOver ? 0 : Math.max(0, cfg.shippingFlat);
  return round2(base + (delivery === "express" ? Math.max(0, cfg.expressExtra) : 0));
}
/** Optional per-tenant cash-on-delivery handling fee (tenant config `codFee`, default 0). */
export const codFeeFor = (tenant: Tenant): number => {
  const n = Number((tenant.config as unknown as { codFee?: number }).codFee);
  return Number.isFinite(n) && n > 0 ? round2(n) : 0;
};

/** Prices every line from the catalogue. Unknown/inactive products are dropped (reported via `dropped`). */
export function priceCart(snap: CatalogSnapshot, tenant: Tenant, lines: CartLine[], id: string): { cart: PricedCart; resolved: Resolved[]; dropped: number; allAvailable: boolean } {
  const out: PricedLine[] = [];
  const resolved: Resolved[] = [];
  let dropped = 0, allAvailable = true;
  for (const l of lines) {
    const product = snap.live ? snap.index.get(l.productId) : undefined;
    const variant = product?.variants.find((v) => v.id === l.variantId);
    if (!product || product.status !== "active" || !variant) { dropped++; continue; }
    const stock = variant.stock;
    const available = stock === null ? l.qty <= MAX_QTY_PER_LINE : stock >= l.qty && stock > 0;
    if (!available) allAvailable = false;
    const unitPrice = round2(variant.price);
    out.push({
      productId: product.id, variantId: variant.id, qty: l.qty, title: product.title, handle: product.handle,
      image: variant.image ?? product.images[0], variantLabel: product.variants.length > 1 ? variant.label : undefined,
      unitPrice, compareAtPrice: variant.compareAtPrice, lineTotal: round2(unitPrice * l.qty), available, maxQty: stock === null ? null : Math.max(0, stock),
    });
    if (available) resolved.push({ product, variant, qty: l.qty });
  }
  const subtotal = round2(out.filter((l) => l.available).reduce((a, l) => a + l.lineTotal, 0));
  const shipping = shippingFor(tenant, subtotal);
  return {
    cart: { id, lines: out, itemCount: out.reduce((a, l) => a + l.qty, 0), subtotal, shipping, total: round2(subtotal + shipping), currency: tenant.config.currency },
    resolved, dropped, allAvailable,
  };
}
