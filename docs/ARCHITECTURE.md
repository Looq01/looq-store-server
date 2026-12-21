# Architecture

**Shape:** one stateless fetch handler (`src/app.ts`) behind two thin entries. All state lives in the database, KV, or an in-isolate cache that is safe to lose.

```
request -> CORS/headers -> tenant (Host subdomain | X-Tenant in dev | DEFAULT_TENANT)
        -> router: access (public|user|admin), rate limit, body cap, CSRF (cookie sessions only)
        -> handler (zod-validated) -> services: db, kv, waitUntil, env
```

| Concern | Choice |
|---|---|
| Runtime | Workers (`fetch` + `scheduled`) or Node `node:http` (>= 22.5), same code |
| SQL | `Db` interface: D1 or `node:sqlite`; SQL migrations in `migrations/` (SQLite dialect) |
| KV | `Kv` interface: Workers KV or in-memory (rate limits, usage counters) |
| Crypto | Web Crypto only: PBKDF2-SHA256 (100k, Workers cap), HMAC tokens, AES-GCM at rest, RS256 JWT, PKCE |
| Tenancy | subdomain -> tenant row; every query has `tenant_id`; caches keyed by tenant |
| Config | per-tenant JSON docs (`docs` table): storefront, ads, payments, mapping |
| Catalogue | read from the source, normalised, indexed in memory (filters, facets, cursor paging); stale-on-error with a Drive revision check and circuit breaker |
| Orders | platform DB is the source of truth; Sheet/Excel get best-effort mirrors into `looq_*` tabs; stock is a signed delta ledger added to base stock |
| Events | tiny in-process `emit/onEvent` (order created, payment received, low stock, sync failed) feeding the Telegram notifier and outbound webhooks |
| AI | provider adapter via fetch (anthropic/openai-compatible) or deterministic demo engine; output validated with zod; payment policy in one function (`canAiPay`) |
| Integrations | `NotifyChannel` interface; Telegram implemented; email/WhatsApp/Slack stubs |

Modules: `catalog/` and `sources/` (data in), `commerce/` (cart, checkout, orders, stock, payments, branding, ads), `auth/`, `ai/`, `mcp/`, `integrations/`, `routes/` (one file per area), `http/`, `storage/`, `crypto/`, `tenancy/`, `contract/` (copy of the frontend `@looq-store/shared` types).

Known limits: in-memory catalogue and stock locks are per isolate (a Worker deployment can briefly oversell across isolates; use a Durable Object or DB reservation if that matters); events do not cross isolates; see [SECURITY.md](SECURITY.md).
