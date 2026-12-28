import type { PaymentMethod } from "../contract/index.js";
import type { Services } from "../services.js";
import { isTrue } from "../env.js";
import { randomId } from "../crypto/index.js";

export type SourceKind = "demo" | "csv" | "excel" | "gsheet" | "medusa";
export interface SourceConfig {
  kind: SourceKind;
  sheetUrl?: string;
  spreadsheetId?: string;
  productsTab?: string;
  /** gsheet only: how the server reaches the sheet. "oauth" = the owner's Google account (drive.file, picked with the Picker); default "service_account" = the sheet is shared with our robot e-mail. */
  auth?: "oauth" | "service_account";
  fileUrl?: string;
  /** Node only (EC2/dev): local .csv/.xlsx path. */
  filePath?: string;
  medusa?: { baseUrl: string; publishableKey: string };
}
export interface TenantConfig {
  source: SourceConfig;
  aiEnabled: boolean;
  /** Only ever true for tenants on OUR hosted Medusa; enforced server-side. */
  aiCanCompletePayment: boolean;
  /** Entitlement: included for Medusa tenants, paid add-on for Sheet tenants. */
  mcpEnabled: boolean;
  currency: string;
  shippingFlat: number;
  freeShippingOver: number;
  expressExtra: number;
  paymentMethods: PaymentMethod[];
  hostedMedusa?: boolean;
  /** AES-GCM encrypted service-account JSON (optional per-tenant override of the platform account). */
  googleSaEncrypted?: string;
}
export interface Tenant { id: string; slug: string; name: string; config: TenantConfig; createdAt: string }

export const defaultTenantConfig = (): TenantConfig => ({
  source: { kind: "demo" },
  aiEnabled: true,
  aiCanCompletePayment: false,
  mcpEnabled: false,
  currency: "INR",
  shippingFlat: 99,
  freeShippingOver: 1999,
  expressExtra: 99,
  paymentMethods: ["cod", "mock"],
});

const cache = new Map<string, { t: Tenant | null; at: number }>();
const TTL = 20_000;
export const clearTenantCache = () => cache.clear();

function rowToTenant(r: any): Tenant {
  return { id: r.id, slug: r.slug, name: r.name, createdAt: r.created_at, config: { ...defaultTenantConfig(), ...JSON.parse(r.config_json || "{}") } };
}

export async function tenantBySlug(svc: Services, slug: string): Promise<Tenant | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < TTL) return hit.t;
  const r = await svc.db.first("SELECT * FROM tenants WHERE slug = ?", slug);
  const t = r ? rowToTenant(r) : null;
  cache.set(slug, { t, at: Date.now() });
  return t;
}
export async function tenantById(svc: Services, id: string): Promise<Tenant | null> {
  const r = await svc.db.first("SELECT * FROM tenants WHERE id = ?", id);
  return r ? rowToTenant(r) : null;
}
export async function listTenants(svc: Services): Promise<Tenant[]> {
  return (await svc.db.all("SELECT * FROM tenants ORDER BY created_at")).map(rowToTenant);
}
export async function createTenant(svc: Services, slug: string, name: string, config: Partial<TenantConfig> = {}): Promise<Tenant> {
  const t: Tenant = { id: randomId("t"), slug, name, createdAt: new Date().toISOString(), config: { ...defaultTenantConfig(), ...config } };
  await svc.db.run("INSERT INTO tenants (id, slug, name, config_json, created_at) VALUES (?,?,?,?,?)", t.id, t.slug, t.name, JSON.stringify(t.config), t.createdAt);
  cache.delete(slug);
  return t;
}
export async function updateTenant(svc: Services, t: Tenant, patch: { name?: string; config?: Partial<TenantConfig> }): Promise<Tenant> {
  const next: Tenant = { ...t, name: patch.name ?? t.name, config: { ...t.config, ...(patch.config ?? {}) } };
  await svc.db.run("UPDATE tenants SET name = ?, config_json = ? WHERE id = ?", next.name, JSON.stringify(next.config), t.id);
  cache.delete(t.slug);
  return next;
}

/** Subdomain rules: 3–40 chars, a–z 0–9 and dashes, not reserved. */
const RESERVED = new Set([
  "www", "api", "admin", "app", "mail", "static", "assets", "cdn", "store", "shop", "dashboard", "login", "signup", "help", "support",
  // brand, money and trust words that would make convincing phishing addresses
  "looq", "looqstore", "official", "team", "staff", "security", "secure", "account", "accounts", "auth", "oauth", "sso", "verify",
  "billing", "pay", "payment", "payments", "checkout", "invoice", "invoices", "refund", "refunds", "razorpay", "stripe", "upi", "bank", "wallet",
  // infrastructure and site sections
  "docs", "doc", "blog", "status", "about", "pricing", "legal", "terms", "privacy", "contact", "careers", "press", "news",
  "test", "dev", "staging", "beta", "demo-admin", "preview", "sandbox", "mcp", "webhook", "webhooks", "smtp", "imap", "pop", "ftp",
  "mx", "ns", "ns1", "ns2", "autodiscover", "autoconfig", "email", "root", "system", "platform", "console", "portal", "cpanel",
]);
const ADMIN_SUFFIX = "-admin";
export const normalizeSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
export async function slugAvailable(svc: Services, slug: string): Promise<boolean> {
  const exempt = (svc.env.BILLING_EXEMPT ?? "demo").split(",").map((s) => s.trim()).filter(Boolean);
  if (exempt.includes(slug) || slug === (svc.env.DEFAULT_TENANT ?? "demo")) return false; // free shops are never handed out
  return slug.length >= 3 && !RESERVED.has(slug) && !slug.endsWith(ADMIN_SUFFIX) && !(await svc.db.first("SELECT 1 AS x FROM tenants WHERE slug = ?", slug));
}
/** Their name if free, else name + random digits (as the owner described). */
export async function suggestSlug(svc: Services, wanted: string): Promise<string> {
  const base = normalizeSlug(wanted) || "store";
  if (await slugAvailable(svc, base)) return base;
  for (let i = 0; i < 20; i++) {
    const cand = `${base.slice(0, 34)}-${Math.floor(1000 + Math.random() * 9000)}`;
    if (await slugAvailable(svc, cand)) return cand;
  }
  return `${base.slice(0, 28)}-${Date.now().toString(36)}`;
}

/** tenant = Host subdomain of BASE_DOMAIN, else X-Tenant (dev), else DEFAULT_TENANT. Creates the default tenant on first use. */
export async function resolveTenant(svc: Services, req: Request): Promise<Tenant | null> {
  const env = svc.env;
  const host = (req.headers.get("host") ?? new URL(req.url).host).toLowerCase().split(":")[0];
  const base = (env.BASE_DOMAIN ?? "").toLowerCase();
  let slug: string | null = null;
  if (base && host.endsWith(`.${base}`)) slug = host.slice(0, -(base.length + 1)).split(".").pop() ?? null;
  // `<slug>-admin.<base>` is that store's admin app (one wildcard DNS/cert level; see docs/deploy-cloudflare.md). Slugs ending in "-admin" are never handed out.
  if (slug && slug.endsWith(ADMIN_SUFFIX) && slug.length > ADMIN_SUFFIX.length) slug = slug.slice(0, -ADMIN_SUFFIX.length);
  // X-Tenant lets a caller pick ANY store: it exists for local development and tests only (default off outside NODE_ENV=development)
  if (!slug && isTrue(env.ALLOW_TENANT_HEADER, env.NODE_ENV === "development")) {
    const h = (req.headers.get("x-tenant") ?? "").trim().toLowerCase();
    if (h && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(h)) return null;
    slug = h || null;
  }
  const def = env.DEFAULT_TENANT ?? "demo";
  if (!slug && base && host === base) return null; // bare platform domain: no store
  const wanted = slug ?? def;
  const found = await tenantBySlug(svc, wanted);
  if (found || wanted !== def) return found;
  // first boot: create the default tenant from env defaults
  const kind = (env.DEFAULT_SOURCE as SourceKind) || "demo";
  const source: SourceConfig = { kind, fileUrl: kind === "csv" || kind === "excel" ? env.DEFAULT_SOURCE_URL : undefined, sheetUrl: kind === "gsheet" ? env.DEFAULT_SOURCE_URL : undefined, filePath: env.DEFAULT_SOURCE_PATH };
  try { return await createTenant(svc, def, "Looq Demo Store", { source }); } catch { return tenantBySlug(svc, def); }
}
