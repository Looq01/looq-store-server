# Internal interfaces (who owns what)

Rules for every file in `src/`:
* Web-standard APIs only (`fetch`, `Request/Response`, `crypto.subtle`, `TextEncoder`, `CompressionStream/DecompressionStream`). **No `node:*` imports** except `src/entry/node.ts` and `src/storage/sqlite.ts`. No Express/Hono, no new dependencies (zod is available).
* ESM + NodeNext: relative imports end in `.js` (`import { x } from "./y.js"`).
* Every DB query is tenant scoped (`WHERE tenant_id = ?`). One tenant can never read another's rows or caches (cache keys include the tenant id).
* Secrets only from `svc.env`; never log secrets, tokens, passwords, card numbers, or full PII.
* Never fail open: protected routes use `access: "user" | "admin"` in route options (the router enforces it, plus CSRF for cookie sessions). If a dependency is down, throw `unavailable(code, msg)` (503).
* Customer PII (name/phone/email/address) is returned only by admin endpoints and to the holder of an order token; public endpoints return `PublicOrder`.
* Validate every request body/query with zod through `c.body(schema)` / `c.parse(schema, x)`.
* Migrations: `migrations/NNNN_name.sql`, SQLite dialect (works on D1 and node:sqlite). Ownership: 0002 catalog, 0003 auth, 0004 commerce, 0005 ai, 0006 telegram. Do not edit `0001_init.sql`.
* Routes: each module owns one `src/routes/<name>.ts` exporting `register(r: Router)`. Add a route with `r.get("/api/…", handler, { access, rate, maxBody })`. Handlers receive `Ctx` (see `src/http/router.ts`): `c.tenant`, `c.svc` (`env`, `db`, `kv`, `waitUntil`), `c.principal()`, `c.body(schema)`, `c.bytes()`, `c.query(name)`, `c.cookies`, `c.addHeader("Set-Cookie", …)`.
* Helpers: `json/cachedJson/text/redirect/noContent` (`src/http/respond.ts`), errors (`src/http/errors.ts`), crypto (`src/crypto/index.ts`: PBKDF2 passwords, HMAC tokens, AES-GCM, RS256 JWT, PKCE, `safeEqual`), `getDoc/putDoc` (`src/storage/docs.ts`), sessions (`src/auth/session.ts`), tenants (`src/tenancy/tenants.ts`), events `emit/onEvent` (`src/services.ts`).
* The contract types (`Product`, `Order`, `StorefrontConfig`, `AdsConfig`, mapping, assistant…) live in `src/contract/` — a copy of the frontend repo's `packages/shared`. Do not change them; if something is missing, note it in your report.

## Cross-module function signatures (code against these exactly)

```ts
// src/catalog/service.ts  (owner: catalog)
export interface CatalogSnapshot {
  index: CatalogIndex;            // src/catalog/index.ts
  products: Product[];            // active + draft + archived (index.query hides non-active unless includeInactive)
  report: ValidationReport | null;
  live: boolean;                  // false when required columns are missing / mapping unconfirmed -> catalogue empty
  stale: boolean;                 // serving last-good data because the source failed
  error?: string;
  fetchedAt: string;
  capabilities: SourceCapabilities;
  sourceLabel: string;            // "Google Sheet" | "Excel" | "CSV (read-only)" | "Medusa" | "Demo data"
  canWriteOrders: boolean;
  checkoutDisabledReason?: string;
}
export function getCatalog(svc: Services, tenant: Tenant, opts?: { force?: boolean }): Promise<CatalogSnapshot>;
export function invalidateCatalog(tenantId: string): void;
export function sourceInfo(svc: Services, tenant: Tenant): Promise<SourceInfo>;   // contract SourceInfo (includes catalogLive, catalogIssues)
export function applyStockOverlay(svc: Services, tenant: Tenant, snap: CatalogSnapshot): Promise<void>; // subtracts stock_adjustments from base stock (called inside getCatalog)

// src/catalog/index.ts
export class CatalogIndex {
  constructor(products: Product[]);
  query(q: ProductQuery): ProductPage;                       // filters, facets (when q.facets), sort, cursor/page
  get(idOrHandle: string): Product | undefined;
  byIds(idsOrHandles: string[]): Product[];                  // preserves request order, skips unknown
  related(p: Product, limit: number): Product[];
  suggest(q: string, limit: number): Product[];
  tree(parent: string | null, depth: number): Category[];
  searchCategories(q: string, limit: number): (Category & { path: string[] })[];
  collections(): { handle: string; name: string; count: number }[];
  adjustStock(productId: string, variantId: string, delta: number): void;   // in-memory, after an order
}

// src/commerce/orders.ts  (owner: commerce)
export function listOrders(svc: Services, tenant: Tenant, o: { status?: OrderStatus; limit?: number; offset?: number; since?: string }): Promise<{ items: Order[]; total: number }>;
export function getOrder(svc: Services, tenant: Tenant, idOrNumber: string): Promise<Order | null>;
export function updateOrderStatus(svc: Services, tenant: Tenant, id: string, status: OrderStatus, actor: string): Promise<Order>; // emits order.status_changed
export function orderStats(svc: Services, tenant: Tenant, o: { sinceDays: number }): Promise<{ orders: number; revenue: number; pending: number; byDay: { day: string; orders: number; revenue: number }[] }>;
// src/commerce/stock.ts
export function adjustStock(svc: Services, tenant: Tenant, productId: string, variantId: string, o: { delta?: number; set?: number }, reason: string, actor: string): Promise<{ stock: number | null }>;
export function lowStock(svc: Services, tenant: Tenant, threshold: number): Promise<{ productId: string; title: string; variantId: string; stock: number }[]>;

// src/ai/admin.ts, src/ai/shopper.ts  (owner: ai)
export function runAdminAssistant(svc: Services, tenant: Tenant, req: AdminAssistantRequest): Promise<AdminAssistantResponse>;
export function runShopperAssistant(svc: Services, tenant: Tenant, req: ShopperAssistantRequest): Promise<ShopperAssistantResponse>;

// src/auth/guard.ts (owner: auth) – used by telegram/others
export function getAuthConfig(svc: Services, tenant: Tenant): Promise<AuthConfig>;
```
Domain events (`emit(svc, event)` from `src/services.ts`): `order.created`, `order.status_changed`, `payment.received`, `stock.low`, `connector.failed`, `mapping.issue`. Subscribe with `onEvent(handler)` at module load (import your module from `src/routes/<yours>.ts` so it registers).
