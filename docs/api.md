> Copy of the HTTP contract shared with the frontend repo (`looq-store/docs/api.md`). Later sections override earlier ones. Telegram details: [telegram.md](telegram.md). Order modes: [order-modes.md](order-modes.md).

# looq-store HTTP API (contract)

Base URL = `VITE_STORE_API_URL` on the web apps (empty string = same origin / Vite dev proxy to `http://localhost:5100`).
All bodies are JSON unless stated. All types live in `@looq-store/shared` (`packages/shared/src/types.ts`).
Errors: `{ "error": { "code": "string", "message": "human readable", "details"?: any } }` with a proper HTTP status.

## Identity of requests

* **Cart**: the server sets an httpOnly cookie `ls_cart` **and** returns the cart id in every cart response (`cart.id`).
  Browsers on a different origin (static hosting) must store the id in `localStorage` and send it as header `X-Cart-Id`.
  Header wins over cookie. If neither is present a new cart is created on first write.
  Always call `fetch(url, { credentials: "include" })` **and** send `X-Cart-Id` when known.
* **Admin**: header `X-Admin-Key: <ADMIN_KEY>` on every `/api/admin/*` call (401 when missing/wrong, 429 when rate-limited).
  The admin key lives only in `sessionStorage` of the admin app, never in a bundle or env.
* **Order access**: `X-Order-Token: <token>` header (or `?token=`). The token is returned by checkout/lookup.

## Public endpoints

| Method + path | Returns |
|---|---|
| `GET /api/health` | `{ ok: true }` |
| `GET /api/source` | `SourceInfo` (source kind, `label` badge text, capabilities, `checkoutEnabled`, `checkoutDisabledReason`, `catalogLive`, `paymentMethods`, `currency`, `shippingFlat`, `freeShippingOver`) |
| `GET /api/storefront` | `StorefrontConfig` (branding, hero, footer, contact, social, `onboarded`) |
| `GET /api/products?q=&category=&brand=&ids=a,b,c&gender=&minPrice=&maxPrice=&sort=newest\|price-asc\|price-desc\|featured&page=1&limit=24` | `ProductPage` (`items`, `total`, `page`, `limit`, `categories:[{name,count}]` for the whole filtered-by-q set) |
| `GET /api/products/:idOrHandle` | `Product` (404 if missing / not active) |
| `GET /api/search/suggest?q=` | `{ items: Pick<Product,"id"\|"handle"\|"title"\|"images"\|"price"\|"currency">[] }` (max 6) |
| `GET /api/cart` | `PricedCart` (empty cart if none) |
| `POST /api/cart/items` `{ productId, variantId, qty }` | `PricedCart` (adds / increments; 409 `out_of_stock` when qty exceeds stock) |
| `PATCH /api/cart/items` `{ variantId, qty }` | `PricedCart` (qty 0 removes) |
| `DELETE /api/cart/items/:variantId` | `PricedCart` |
| `DELETE /api/cart` | empty `PricedCart` |
| `POST /api/checkout` `{ address: Address, delivery: "standard"\|"express", paymentMethod: "cod"\|"mock"\|"razorpay", card?: { number, name, expiry, cvc } }` + optional header `Idempotency-Key` | `{ order: PublicOrder, token: string }`. 409 `checkout_disabled` (source read-only, message explains), 422 validation errors `details: AddressErrors`, 402 `payment_failed` |
| `GET /api/orders/:id` (+ `X-Order-Token`) | `PublicOrder` (no phone/email/street address) |
| `POST /api/orders/lookup` `{ orderNumber, contact }` (`contact` = the email or phone used) | `{ order: PublicOrder, token }` (generic 404 on mismatch) |
| `POST /api/newsletter` `{ email }` | `{ ok: true }` |
| `GET /api/events` | Server-Sent Events; `data:` lines are JSON `StoreEvent`; comment heartbeat every 25 s |

`mock` card payment: any 16-digit number succeeds except `4000000000000002` (declined). `delivery`: standard = base shipping, express = base + 99.

Shipping: `shippingFlat` unless subtotal >= `freeShippingOver`.

## Admin endpoints (`X-Admin-Key`)

| Method + path | Notes |
|---|---|
| `GET /api/admin/ping` | `{ ok: true, source: SourceInfo }` – use as the "key prompt" validator |
| `GET /api/admin/stats` | `{ orders, revenue, pendingOrders, products, lowStock: number, currency }` |
| `GET /api/admin/source` | `{ info: SourceInfo, connection: Record<string,string> /* non-secret details: sheet id, file path, base url… */, report: ValidationReport \| null, template: { csv: string, xlsx: string } /* download urls */ }` |
| `POST /api/admin/source/validate` | re-reads the source, returns fresh `ValidationReport` |
| `GET /api/admin/source/template?format=csv\|xlsx` | file download of the standard template (header + 2 example products) |
| `GET /api/admin/products?q=&page=&limit=&status=` | `ProductPage` including draft/archived |
| `POST /api/admin/products` `Product-ish` | 409 `read_only_source` unless `capabilities.catalogEdit` |
| `PUT /api/admin/products/:id`, `DELETE /api/admin/products/:id` | same rule |
| `PATCH /api/admin/products/:id/stock` `{ variantId, stock?: number, delta?: number }` | works on every writable source (sheets log a delta in `looq_stock_log`) |
| `GET /api/admin/orders?status=&page=&limit=` | `{ items: Order[], total, page, limit }` (full PII – admin only) |
| `GET /api/admin/orders/:id` | `Order` |
| `PATCH /api/admin/orders/:id/status` `{ status: OrderStatus }` | `Order` |
| `POST /api/admin/import?filename=products.csv\|products.xlsx&dryRun=1` raw body (`Content-Type: application/octet-stream`) | `{ report: ValidationReport, imported: number, dryRun: boolean }`. With `dryRun=1` only validates. Real import only when `catalogEdit`; otherwise 409 `read_only_source` (message tells the owner to edit the sheet/file) |
| `GET /api/admin/storefront` / `PUT /api/admin/storefront` | `StorefrontConfig` (PUT merges partial; validates hex accent, URL-ish fields) |
| `POST /api/admin/storefront/import?filename=storefront.csv\|.json` raw body | `{ config: StorefrontConfig }` (CSV is `key,value` rows, see `samples/storefront.csv`) |
| `GET /api/admin/subscribers` | newsletter emails (admin only) |

## Webhook

`POST /webhooks/gsheet` with header `X-Webhook-Secret: <GSHEET_WEBHOOK_SECRET>` (constant-time compared) → `202 { ok: true }`, triggers an immediate re-read + diff.

## Order lifecycle

`pending` (COD placed) → `processing` → `shipped` → `delivered`; card (mock) orders start `paid`. `cancelled`/`refunded` terminal.
`PublicOrder.paymentStatus` is `unpaid` for COD until delivered.

---

# v2 additions (generic catalogue at scale, ads, image proxy) — these override anything above that conflicts

looq-store is a **general** e-commerce platform (electronics, home, beauty, grocery, fashion…): no apparel-specific logic.

## Catalogue query (`GET /api/products`)

Query params (all optional, multi-values comma-separated, values URL-encoded):
`q`, `category` (slash handle path, **includes descendants**), `collection`, `brand`, `color`, `size`, `tag`, `gender`, `attr.<Name>=v1,v2` (dynamic attribute filters), `minPrice`, `maxPrice`, `minDiscount` (percent), `minRating`, `inStock=1`, `ids`, `sort=relevance|newest|price-asc|price-desc|discount|popularity|featured`, `limit` (≤ 60, default 24), `cursor` (opaque, from `nextCursor`; preferred for infinite scroll) or `page`, `facets=1` (include `facets: Facets` – counts reflect all *other* active filters, like Amazon/Myntra; computed server-side and cached ~30 s).
Response `ProductPage`: `{ items, total, page, limit, nextCursor, categories, facets? }`. `nextCursor: null` = end. Catalogue endpoints send `ETag` + `Cache-Control: public, max-age=15, stale-while-revalidate=60` and honour `If-None-Match` (304).
Sponsored products are *not* mixed in by the server; the storefront asks `GET /api/ads/sponsored` and interleaves them with an "Ad" label.

## Categories (tree of arbitrary depth, can be thousands of nodes)

| Endpoint | Returns |
|---|---|
| `GET /api/categories?parent=<handle>&depth=1` | `{ items: Category[] }` children of `parent` (omit/`root` = top level). `depth` 0–3; deeper children only come on expand. Cached. |
| `GET /api/categories/tree?depth=2` | `{ items: Category[] }` top levels with nested `children` (mega-menu). |
| `GET /api/categories/search?q=&limit=20` | `{ items: (Category & { path: string[] })[] }` — search inside the whole tree (for the sidebar search box). |
| `GET /api/categories/:handle...` (use `GET /api/category?handle=a/b/c`) | `{ category: Category, breadcrumb: {name, handle}[], children: Category[] }` |
| `GET /api/collections` | `{ items: { handle, name, count }[] }` |

`Category.handle` is a slash path (`electronics/phones/android`); storefront routes use `/c/*` (splat) with that path.
`GET /api/products/:idOrHandle/related?limit=12` → `{ items: Product[] }` (same leaf category, then parent).

## Images

`GET /img?url=<encoded absolute https url>&w=<px>&q=<1-100>&fmt=auto|webp|avif|jpeg` is the image helper endpoint. Because no image library is allowed, the server **does not resize bytes itself**; it validates the URL against `IMAGE_HOST_ALLOWLIST`, and answers with a `302` redirect to the best CDN transform (Unsplash / Cloudinary / imgix / Shopify CDN / picsum param rewriting) or, for unknown hosts, streams the original with long `Cache-Control`. Storefronts should prefer the client helper `imageUrl(src, { w, q })` (pure function in storefront `src/lib/image.js`) which rewrites known CDN URLs directly (no round trip) and falls back to `/img` otherwise. Grids must never load images wider than 2× their rendered width; always `loading="lazy"`, `decoding="async"`, `srcset`/`sizes`, blur-up background colour.

## Ads

Config model: `AdsConfig`, `AdPlacement`, `AdCreative` in `@looq-store/shared` (`ads.ts`). Ads never appear in checkout/payment.

| Endpoint | Notes |
|---|---|
| `GET /api/ads/config` | `PublicAdsConfig` (no secrets; ids are public by nature) |
| `GET /api/ads/direct?placement=<AdPlacementId>&device=desktop\|mobile` | `{ ad: { id, name, sponsor, mediaKind, mediaUrl, alt, clickUrl } \| null }` – weighted rotation among active, scheduled creatives; `clickUrl` = `/api/ads/:id/click` |
| `GET /api/ads/sponsored?category=&q=&limit=6` | `{ items: Product[] }` (products flagged `sponsored`, relevant to the context) |
| `POST /api/ads/event` `{ kind: "impression"\|"click", adId?: string, productId?: string, placement: AdPlacementId }` | `204`; rate-limited; counts aggregated |
| `GET /api/ads/:id/click` | counts the click, `302` to the creative's link (only http/https destinations) |
| `GET /ads.txt` | text/plain from `AdsConfig.adsTxt` |

Admin (`X-Admin-Key`): `GET/PUT /api/admin/ads` (AdsConfig), `GET/POST /api/admin/ads/creatives`, `PUT/DELETE /api/admin/ads/creatives/:id`, `GET /api/admin/ads/stats` → `{ creatives: {id, impressions, clicks, ctr}[] }`, `PATCH /api/admin/products/:id/sponsored { sponsored: boolean }` (works on every source; flags are stored in the server's own data store, never in the product source).

## Storefront config additions

`StorefrontConfig.home.sections: HomeSection[]` is the homepage builder (see `HomeSection` docs in `types.ts`); empty = `DEFAULT_HOME_SECTIONS`. `GET /api/storefront` returns it; `PUT /api/admin/storefront` replaces it (server validates colours/URLs/section types and caps sizes).

## Tenancy

The server resolves a *tenant* per request from the `Host` subdomain (fallback: single default tenant). Clients don't need to do anything special; just call the same API base. Never put tenant ids in URLs.

---

# v3 additions — platform server, auth, column mapping, AI (binding; overrides conflicts above)

## Architecture in one paragraph

Store owners never host a server. `looq-store-server` is OUR multi-tenant, serverless-first platform server (Web-standard `fetch` handlers; Cloudflare Workers or plain Node on EC2): signup/onboarding, tenant config, per-tenant customer+admin auth, the Google Sheet/Excel/CSV connector, AI endpoints and (later) MCP. Every request is tenant-scoped: tenant = subdomain of the `Host` header (or `X-Tenant` header, or the single default tenant in local dev). Web apps just call the same API base. Medusa tenants: the storefront talks directly to the tenant's Medusa; the platform only stores config and proxies AI/MCP.

`GET /api/tenant/public` → `{ slug, name, backend: "looq"|"medusa", medusa?: { baseUrl, publishableKey }, features: { ai: boolean, google: boolean, mcp: boolean }, aiCanCompletePayment: boolean }`. Web apps read it first. When `backend === "medusa"` the storefront uses the Medusa backend adapter (products/carts/checkout/auth via the Medusa v2 Store API at `medusa.baseUrl` with header `x-publishable-api-key`), still using the platform for storefront config, ads and the assistant. `GET /store/*` on OUR server mirrors a read-only subset of the Medusa v2 Store API shapes (`/store/products`, `/store/product-categories`, `/store/collections`) so one adapter can serve both.

## Auth (per tenant; customers and admins share ONE login)

Cookie session `ls_session` (httpOnly, SameSite=Lax, Secure in prod) + readable `ls_csrf` cookie. State-changing requests authenticated by cookie must send `X-CSRF-Token: <value of ls_csrf>` (also returned by `GET /api/auth/me` as `csrfToken`). Cross-site static hosting alternative: send header `X-Auth-Mode: bearer` on login → response includes `accessToken`; then send `Authorization: Bearer <accessToken>` (no CSRF needed). Keep it in memory/sessionStorage only.

| Endpoint | Body → Response |
|---|---|
| `GET /api/auth/providers` | `AuthProviders` |
| `POST /api/auth/register` | `{ name, email, password }` → `201 { ok: true, verificationRequired: boolean }` (generic; never reveals whether the email exists) |
| `POST /api/auth/verify` | `{ token }` → `{ ok: true }` (single-use, 24h) |
| `POST /api/auth/resend` | `{ email }` → `202 { ok: true }` |
| `POST /api/auth/login` | `{ email, password }` → `{ user: User, csrfToken, accessToken? }`; `401 invalid_credentials` (generic), `403 email_not_verified`, `429 locked` (`retryAfterSeconds`) |
| `POST /api/auth/logout` / `POST /api/auth/logout-all` | `{ ok: true }` |
| `GET /api/auth/me` | `{ user: User \| null, csrfToken }` |
| `PATCH /api/auth/me` | `{ name?, phone? }` → `{ user }` |
| `POST /api/auth/forgot` | `{ email }` → `202 { ok: true }` always |
| `POST /api/auth/reset` | `{ token, password }` → `{ ok: true }` (signed, single-use, 1h) |
| `POST /api/auth/change-password` | `{ currentPassword, newPassword }` → `{ ok: true }` (other sessions revoked) |
| `GET /api/auth/google/start?redirect=/path` | 302 to Google (OAuth code + PKCE); only when `providers.google.enabled` |
| `GET /api/auth/google/callback` | sets session, 302 back to `redirect` (same-origin path only) |
| `GET /api/account/orders` | `{ items: PublicOrder[] }` for the logged-in user (checkout links the order to the account when logged in; guest checkout stays possible) |

Roles: `customer`, `staff`, `admin`. `/api/admin/*` accepts a session with role admin/staff **or** (bootstrap only) `X-Admin-Key`. `POST /api/admin/bootstrap-admin { name, email, password }` creates the first admin (needs `X-Admin-Key`).
Admin: `GET/PUT /api/admin/auth` (`AuthConfig`), `GET /api/admin/users`, `POST /api/admin/users { name, email, password, role }`, `PATCH /api/admin/users/:id { role?, disabled? }`.

## Column mapping (self-serve, any time) — `@looq-store/shared` `mapping.ts`: `MappingStatus`, `ColumnMap`, `suggestMapping`, `diffMapping`, `applyMapping`

| Endpoint | Notes |
|---|---|
| `GET /api/admin/source/mapping` | `MappingStatus` for the current sheet/file (header + ~5 sample rows) |
| `POST /api/admin/source/mapping/check` | "Check sheet": force re-read, recompute suggestions, `diffMapping` vs saved map, row-level issues, preview of first rows as store products |
| `PUT /api/admin/source/mapping` `{ mappings, custom, ignored }` | saves a NEW versioned confirmed `ColumnMap` → fresh `MappingStatus` |
| `POST /api/admin/source/mapping/preview` same body | previews an unsaved mapping (nothing saved) |
| `GET /api/admin/source/mapping/history` | `{ items: ColumnMap[] }` |

Auto-confirmed only when every required field maps with confidence ≥ 0.85; otherwise `state = needs_mapping` and the catalogue stays offline until the owner confirms. Removed/new columns → `state = needs_remap` + `issues` (previous mapping keeps serving rows whose columns still exist). Never writes to the owner's product tabs. Not applicable to demo/medusa (`state: "unsupported"`).

## AI assistants (types in `@looq-store/shared` `assistant.ts`; zod in `@looq-store/shared/schemas`)

* `POST /api/assistant` (alias `/store/assistant`) — shopper. Public, rate-limited, body ≤ 8 KB. `ShopperAssistantRequest` → `ShopperAssistantResponse` (`products` are verified real catalogue ids; fetch cards with `GET /api/products?ids=`). Actions are *suggestions the UI executes* (`apply_filters`, `open_product`, `add_to_cart`; the UI may also drive address/shipping/coupon/review steps through normal cart/checkout calls). It can NEVER complete payment: the final Pay is a human click (per-tenant `aiCanCompletePayment`, default false, hosted-Medusa tenants only, enforced server-side).
* `POST /api/admin/assistant` (alias `/admin/assistant`) — admin only. `AdminAssistantRequest` → `AdminAssistantResponse` with `proposals: {id,title,ops[]}`. Ops are applied **by the admin UI** and saved through the normal authenticated endpoints; the assistant never writes.
* `mode: "ai" | "demo"` — `demo` is a deterministic engine when `AI_PROVIDER` is unset. Show a small "Demo AI" tag when `mode === "demo"`.

## Misc

`GET/PUT /api/admin/tenant` — owner-editable tenant settings `{ name, aiEnabled }`; read-only flags `aiCanCompletePayment`, `mcpEnabled` (entitlement), `backend`.

---

# v4 additions — branding/pages, Telegram integration, relay

## Branding, pages, "Powered by looq"
`StorefrontConfig` gained `theme` (`background` white|warm|cool, `fontPair` inter|serif-sans|rounded; the server rejects an `accent` with poor contrast against white text), `faviconUrl`, `pages` (Markdown per `StorePageKey`: terms, privacy, shipping, returns, about, contact, faq; `{{store_name}}`-style placeholders substituted at render time; empty = `DEFAULT_PAGES` placeholder text) and `whiteLabel` (server controlled; the admin can never set it). `GET /api/storefront` returns the merged config. The storefront MUST always render a small "Powered by looq" footer badge unless `whiteLabel === true`. Markdown is rendered safely by the clients (no raw HTML).

## Telegram (admin only; bot token/secret only from server env)
| Endpoint | Notes |
|---|---|
| `GET /api/admin/integrations/telegram` | `TelegramStatus` (`configured:false` when no bot token) |
| `POST /api/admin/integrations/telegram/link` | one-time 10-minute code → `TelegramLink` (`deepLink` = `https://t.me/<bot>?start=<code>`) |
| `DELETE /api/admin/integrations/telegram` | disconnect the calling admin |
| `PUT /api/admin/integrations/telegram/prefs` | `NotifyPrefs` |
| `POST /api/admin/integrations/telegram/test` | sends a test message to the calling admin |
| `POST /api/integrations/telegram/webhook` | Telegram → server; header `X-Telegram-Bot-Api-Secret-Token` checked |
| `GET/PUT /api/admin/integrations/relay` | `{ hasKey, keyHint?, webhookUrl? }`; `POST …/relay/key` rotates and returns the key ONCE |
| `POST /api/integrations/telegram/relay` | bot-to-bot/automation commands, `X-Relay-Key` per-tenant key |

## v5: order modes (chat order, own payment provider, hosted)

`StorefrontConfig.orderModes` (public via `GET /api/storefront`; secrets never included):
- `hosted`: platform checkout (cod/mock/razorpay). The only mode for Medusa and looq-hosted stores.
- `chat`: WhatsApp / Telegram order. Built fully in the browser. Message from `template` with placeholders; `wa.me/<number>?text=`; Telegram via `t.me/share/url` or `t.me/<username>` with the text copied. Order ref is generated client-side (`LQ-XXXXXX`). The summary page `/o#<base64url cart>` works without any server.
- `ownPayment`: the owner's own gateway. Client uses publishable key only. `upi` builds `upi://pay?pa=&am=&tn=<ref>`, `link` opens `paymentLink`, `razorpay`/`stripe` need the secret on the platform server.

Server endpoints (all optional for Sheet stores; the storefront must work when they are unreachable):
- `POST /api/orders/chat` body `{ref, items:[{handle|productId, variantId?, qty}], customer:{name?,phone?,address?,note?}, channel:"whatsapp"|"telegram"|"upi"|"link", total?}` records the intent in the owner's admin (status `pending`, paymentStatus `unpaid`; the admin shows it as awaiting payment); prices are recomputed server-side; returns `{ref, orderNumber, token}`. Rate limited.
- `PUT /api/admin/payments/provider` body `{provider, secretKey?, webhookSecret?}` stores secrets AES-GCM encrypted, write-only; `GET` returns `{provider, secretConfigured}`.
- `POST /api/orders/own-payment` creates a gateway order with the tenant's own keys; `POST /webhooks/tenant-payments/:tenantId/:provider` verifies the owner's webhook secret and marks the order paid.
- `PATCH /api/admin/orders/:id/status` can mark chat/UPI orders `paid`, `processing`, `shipped`, `delivered`, `cancelled`.
The AI assistant may prepare the cart and the message but never opens the chat link or pays: the shopper taps the button.
