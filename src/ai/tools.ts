/**
 * Shopper tool layer. Used by the LLM tool-call loop AND the demo engine, so the payment boundary has exactly one path.
 * Read tools return grounded catalogue facts; "action" tools return suggestions the storefront executes through its
 * normal cart/checkout calls (the server never mutates a cart here); `complete_payment` is gated by canAiPay().
 */
import { z } from "zod";
import type { Product, ProductQuery, ShopperAction } from "../contract/index.js";
import { formatMoney } from "../contract/money.js";
import type { CatalogIndex } from "../catalog/index.js";
import type { Tenant } from "../tenancy/tenants.js";
import { canAiPay, PAYMENT_REFUSAL_MESSAGE, SHOPPER_TOOL_NAMES, type ShopperToolName } from "./policy.js";
import { cleanData } from "./sanitize.js";

export interface ProductCard {
  id: string; handle: string; title: string; price: number; compareAtPrice?: number; discountPercent: number; currency: string;
  priceText: string; image?: string; category: string; brand?: string; rating?: number; inStock: boolean; colors: string[]; sizes: string[];
}
/** Additive hint for the storefront UI: a checkout step it should drive through its normal cart/checkout endpoints. */
export interface UiStep { type: "set_address_field" | "pick_shipping" | "prepare_checkout" | "complete_payment"; field?: string; value?: string; method?: string }

export interface ToolEnv { tenant: Tenant; index: CatalogIndex }
export interface ToolResult {
  ok: boolean;
  /** true when the server refused on policy grounds (payment boundary). */
  refused?: boolean;
  message?: string;
  data?: unknown;
  action?: ShopperAction;
  uiStep?: UiStep;
  productIds?: string[];
}

const COLOR_OPT = /^colou?rs?$/i;
const SIZE_OPT = /^sizes?$/i;
export const isActive = (p: Product | undefined): p is Product => !!p && p.status === "active";
export const inStock = (p: Product) => p.stock === null || p.stock > 0;
const optValues = (p: Product, re: RegExp) => p.options.filter((o) => re.test(o.name)).flatMap((o) => o.values).slice(0, 8).map((v) => cleanData(v, 30));

export function toCard(p: Product): ProductCard {
  return {
    id: p.id, handle: p.handle, title: cleanData(p.title, 120), price: p.price, compareAtPrice: p.compareAtPrice, discountPercent: p.discountPercent,
    currency: p.currency, priceText: formatMoney(p.price, p.currency), image: p.images?.[0], category: cleanData(p.category, 60),
    brand: p.brand ? cleanData(p.brand, 60) : undefined, rating: p.rating, inStock: inStock(p), colors: optValues(p, COLOR_OPT), sizes: optValues(p, SIZE_OPT),
  };
}
/** Compact, injection-defused projection of a product for prompts/tool results (no long description). */
export function compact(p: Product) {
  const c = toCard(p);
  return { id: c.id, title: c.title, price: c.price, currency: c.currency, discountPercent: c.discountPercent, category: c.category, brand: c.brand, rating: c.rating, inStock: c.inStock, colors: c.colors, sizes: c.sizes, summary: cleanData(p.shortDescription ?? p.description ?? "", 160) };
}

const num = z.coerce.number().finite();
const searchArgs = z.object({
  q: z.string().max(120).optional(), category: z.string().max(120).optional(), color: z.string().max(40).optional(),
  minPrice: num.min(0).optional(), maxPrice: num.min(0).optional(), inStock: z.boolean().optional(),
  sort: z.enum(["relevance", "newest", "price-asc", "price-desc", "discount", "popularity", "featured"]).optional(),
  limit: z.coerce.number().int().min(1).max(8).optional(),
});
const idArgs = z.object({ id: z.string().max(120) });
const compareArgs = z.object({ ids: z.array(z.string().max(120)).min(2).max(4) });
const addArgs = z.object({ productId: z.string().max(120), variantId: z.string().max(120).optional(), qty: z.coerce.number().int().min(1).max(10).optional() });
export const ADDRESS_FIELDS = ["fullName", "phone", "email", "line1", "line2", "city", "state", "pincode", "country"] as const;
const addressArgs = z.object({ field: z.enum(ADDRESS_FIELDS), value: z.string().max(200) });
const shipArgs = z.object({ method: z.enum(["standard", "express"]) });

/** Resolve a category given by handle or by name. */
function resolveCategory(index: CatalogIndex, v: string): string | undefined {
  const s = cleanData(v, 120);
  if (!s) return undefined;
  const hit = index.searchCategories(s.replace(/[\/>-]+/g, " "), 1)[0];
  return hit?.handle;
}

export function searchCatalogue(index: CatalogIndex, a: z.infer<typeof searchArgs>): Product[] {
  const q: ProductQuery = { limit: a.limit ?? 6, sort: a.sort };
  if (a.q) q.q = cleanData(a.q, 120);
  if (a.category) { const h = resolveCategory(index, a.category); if (h) q.category = h; else q.q = [q.q, cleanData(a.category, 60)].filter(Boolean).join(" "); }
  if (a.color) q.color = [cleanData(a.color, 40)];
  if (a.minPrice != null) q.minPrice = a.minPrice;
  if (a.maxPrice != null) q.maxPrice = a.maxPrice;
  if (a.inStock) q.inStock = true;
  return index.query(q).items.filter(isActive);
}

const invalid = (e: z.ZodError): ToolResult => ({ ok: false, message: `Invalid arguments: ${e.issues.slice(0, 3).map((i) => i.path.join(".") + " " + i.message).join("; ")}` });

export function runShopperTool(env: ToolEnv, name: string, rawArgs: unknown): ToolResult {
  if (!(SHOPPER_TOOL_NAMES as readonly string[]).includes(name)) return { ok: false, message: `Unknown tool "${cleanData(name, 40)}".` };
  const n = name as ShopperToolName;
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { index, tenant } = env;
  switch (n) {
    case "search_products": {
      const r = searchArgs.safeParse(args); if (!r.success) return invalid(r.error);
      const items = searchCatalogue(index, r.data);
      return { ok: true, data: items.map(compact), productIds: items.map((p) => p.id) };
    }
    case "get_product": {
      const r = idArgs.safeParse(args); if (!r.success) return invalid(r.error);
      const p = index.get(r.data.id);
      if (!isActive(p)) return { ok: false, message: "No such product." };
      return { ok: true, productIds: [p.id], data: { ...compact(p), description: cleanData(p.description ?? "", 600), material: p.material ? cleanData(p.material, 80) : undefined, variants: p.variants.slice(0, 20).map((v) => ({ id: v.id, label: cleanData(v.label, 60), price: v.price, stock: v.stock })) } };
    }
    case "compare_products": {
      const r = compareArgs.safeParse(args); if (!r.success) return invalid(r.error);
      const ps = index.byIds(r.data.ids).filter(isActive);
      if (ps.length < 2) return { ok: false, message: "I need at least two existing products to compare." };
      return { ok: true, productIds: ps.map((p) => p.id), data: ps.map((p) => ({ ...compact(p), material: p.material ? cleanData(p.material, 60) : undefined, attributes: Object.fromEntries(Object.entries(p.attributes ?? {}).slice(0, 8).map(([k, v]) => [cleanData(k, 30), cleanData(v, 60)])) })) };
    }
    case "list_categories":
      return { ok: true, data: index.tree(null, 1).slice(0, 20).map((c) => ({ handle: c.handle, name: cleanData(c.name, 60), count: c.productCount, children: (c.children ?? []).slice(0, 8).map((x) => cleanData(x.name, 60)) })) };
    case "add_to_cart": {
      const r = addArgs.safeParse(args); if (!r.success) return invalid(r.error);
      const p = index.get(r.data.productId);
      if (!isActive(p)) return { ok: false, message: "That product isn't available." };
      let variantId = r.data.variantId;
      if (variantId && !p.variants.some((v) => v.id === variantId)) return { ok: false, message: "That variant doesn't exist for this product." };
      if (!variantId && p.variants.length === 1) variantId = p.variants[0].id;
      const v = variantId ? p.variants.find((x) => x.id === variantId) : undefined;
      const qty = r.data.qty ?? 1;
      if (v && v.stock !== null && v.stock < qty) return { ok: false, message: `Only ${Math.max(0, v.stock)} left in that option.` };
      if (!v && !inStock(p)) return { ok: false, message: "That product is out of stock." };
      return { ok: true, productIds: [p.id], message: variantId ? "Ready to add." : "Pick a variant first.", action: { type: "add_to_cart", payload: { productId: p.id, ...(variantId ? { variantId } : {}), qty }, label: `Add ${cleanData(p.title, 40)} to cart` } };
    }
    case "set_address_field": {
      const r = addressArgs.safeParse(args); if (!r.success) return invalid(r.error);
      const value = cleanData(r.data.value, 200);
      if (!value) return { ok: false, message: "That value is empty." };
      if (r.data.field === "phone" && !/^[+\d][\d\s-]{6,16}$/.test(value)) return { ok: false, message: "That phone number doesn't look right." };
      if (r.data.field === "pincode" && !/^[A-Za-z0-9 -]{3,10}$/.test(value)) return { ok: false, message: "That pincode doesn't look right." };
      if (r.data.field === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return { ok: false, message: "That email doesn't look right." };
      return { ok: true, uiStep: { type: "set_address_field", field: r.data.field, value } };
    }
    case "pick_shipping": {
      const r = shipArgs.safeParse(args); if (!r.success) return invalid(r.error);
      return { ok: true, uiStep: { type: "pick_shipping", method: r.data.method } };
    }
    case "prepare_checkout":
      return { ok: true, message: "Your cart is ready for review. The customer taps Pay themselves.", uiStep: { type: "prepare_checkout" } };
    case "complete_payment":
      if (!canAiPay(tenant)) return { ok: false, refused: true, message: PAYMENT_REFUSAL_MESSAGE };
      // Allowed by policy (hosted Medusa + explicit opt-in): the storefront/commerce module executes the payment, never this layer.
      return { ok: true, message: "Payment is handed to the hosted checkout for confirmation.", uiStep: { type: "complete_payment" } };
  }
}

/** Tool descriptions given to the model (kept short; the model emits {"tool_calls":[{"name","args"}]}). */
export const SHOPPER_TOOL_DOC = `search_products {q?, category?, color?, minPrice?, maxPrice?, inStock?, sort?, limit?}
get_product {id}
compare_products {ids: [2-4 ids]}
list_categories {}
add_to_cart {productId, variantId?, qty?}
set_address_field {field: fullName|phone|email|line1|line2|city|state|pincode|country, value}
pick_shipping {method: standard|express}
prepare_checkout {}
complete_payment {}   (the server will refuse this unless the store allows it; never promise the customer that you paid)`;
