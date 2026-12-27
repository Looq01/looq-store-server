# looq-store-server

The server behind **looq store**: an open-source, AI-first online shop for small sellers who don't build websites. An owner connects a Google Sheet (or Excel, CSV or Medusa) and gets a shop, an admin and an AI assistant that answers customers and prepares their orders. Owners never run a server; this is the one shared server that does the work.

The shop and admin apps live in [`looq-store`](https://github.com/Looq01/looq-store), with screenshots and the full vision. In short: Sheets today, Tally and other business software next; AI that replies to customers and handles orders; and an [MCP](https://modelcontextprotocol.io) endpoint so other AI agents can shop from any looq store, under rules the owner sets.

* Serverless first: plain `fetch` handlers (`Request -> Response`), no Express, no Hono, one runtime dependency (`zod`).
* Two thin entries: `src/entry/worker.ts` (Cloudflare Workers) and `src/entry/node.ts` (plain Node >= 22.5 on EC2/VM).
* Storage behind interfaces: D1 + KV on Workers, `node:sqlite` + in-memory KV on Node. SQL migrations in `migrations/`.
* Tenant-ready from day one: every row and cache key carries a tenant id; the tenant comes from the subdomain (`acme.<BASE_DOMAIN>`).

```mermaid
flowchart LR
  SF[Storefront SPA] -->|/api, /img| API
  AD[Admin SPA] -->|/api/admin| API
  TG[Telegram] -->|webhook| API
  subgraph API[looq-store-server]
    R[Router: tenant, auth, CSRF, rate limit] --> C[Catalog + index]
    R --> O[Orders, stock, payments]
    R --> A[AI assistants + MCP]
    R --> N[Notifier + Telegram bot]
  end
  C --> S[(Sheet / Excel / CSV / Medusa / demo)]
  O --> DB[(D1 or SQLite)]
  API --> KV[(KV: rate limits, caches)]
```

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/FAILURE_MODES.md](docs/FAILURE_MODES.md), [docs/SECURITY.md](docs/SECURITY.md), [docs/sources.md](docs/sources.md), [docs/medusa.md](docs/medusa.md), [docs/api.md](docs/api.md), [docs/telegram.md](docs/telegram.md), [docs/ai.md](docs/ai.md), [docs/mcp.md](docs/mcp.md), [docs/order-modes.md](docs/order-modes.md).

## Quick start

### One command (Docker)

```sh
docker compose up --build      # http://localhost:5100/api/health
```
Starts the server with the built-in demo shop and keeps its data in a Docker volume. Nothing else is needed: storage is SQLite inside the container. For the whole stack (storefront, admin and site too), run `docker compose up --build` in [`looq-store`](https://github.com/Looq01/looq-store) instead.

### Without Docker

```sh
npm install
npm run build
NODE_ENV=development DEFAULT_TENANT=demo DEFAULT_SOURCE=demo node dist/entry/node.js   # http://localhost:5100
sh tests/smoke.sh                                                                      # curl smoke test
npm test                                                                               # in-process test suite
```
`DEFAULT_SOURCE=demo` serves a built-in 385 product catalogue. Use `csv`/`excel` with `DEFAULT_SOURCE_URL` or `DEFAULT_SOURCE_PATH`, or configure a source per tenant from the admin.

## Run on Cloudflare (Workers + D1 + KV)

```sh
cp wrangler.toml.example wrangler.toml          # fill in ids
npx wrangler d1 create looq-store && npx wrangler kv namespace create KV
npx wrangler d1 migrations apply looq-store --remote
npx wrangler secret put SESSION_SECRET          # 32+ random chars
npx wrangler secret put ADMIN_KEY               # 16+ chars, bootstrap only
npx wrangler deploy
```
Set `BASE_DOMAIN`, `CORS_ORIGINS`, `PUBLIC_API_URL` in `[vars]`. The cron trigger (`*/10 * * * *`) sends Telegram daily summaries. This repo never deploys anything by itself.

Full walkthrough for non-experts (DNS, wildcard shop addresses, secrets, email, AI, cost): [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md).

## Run on EC2 (node + systemd or pm2)

Requires Node >= 22.5 (`node:sqlite`). No Docker needed.
```sh
npm ci && npm run build
cp .env.example .env     # fill values; keep it out of git
```
systemd (`/etc/systemd/system/looq-store.service`):
```ini
[Service]
WorkingDirectory=/opt/looq-store-server
EnvironmentFile=/opt/looq-store-server/.env
ExecStart=/usr/bin/node dist/entry/node.js
Restart=always
User=looq
[Install]
WantedBy=multi-user.target
```
or `pm2 start dist/entry/node.js --name looq-store --node-args="--env-file=.env"`. Put nginx/Caddy/ALB in front for TLS and set `TRUST_PROXY=true` (and `NODE_ENV=production`). Back up `DATABASE_PATH` (a single SQLite file).

## Environment

See [.env.example](.env.example); every variable is documented in `src/env.ts`. Production requires `SESSION_SECRET` (32+ chars), `CORS_ORIGINS`, and `PUBLIC_API_URL` or `BASE_DOMAIN`.

| Group | Variables |
|---|---|
| Core | `NODE_ENV PORT DATABASE_PATH BASE_DOMAIN DEFAULT_TENANT SESSION_SECRET ADMIN_KEY CORS_ORIGINS TRUST_PROXY` |
| Links | `PUBLIC_API_URL STOREFRONT_URL ADMIN_URL COOKIE_SAMESITE COOKIE_SECURE PLATFORM_SIGNUP` |
| Sources | `DEFAULT_SOURCE DEFAULT_SOURCE_URL DEFAULT_SOURCE_PATH GOOGLE_SA_EMAIL GOOGLE_SA_PRIVATE_KEY GSHEET_WEBHOOK_SECRET` |
| Mail | `MAILER RESEND_API_KEY MAIL_FROM` |
| AI | `AI_PROVIDER AI_API_KEY AI_MODEL AI_BASE_URL AI_DAILY_LIMIT` (unset = demo engine) |
| Telegram | `TELEGRAM_BOT_TOKEN TELEGRAM_BOT_USERNAME TELEGRAM_WEBHOOK_SECRET` |
| Payments | `RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET ALLOW_MOCK_PAYMENTS` |

## Telegram setup (BotFather)

1. Talk to `@BotFather`, `/newbot`, copy the token and the bot username.
2. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` and a random `TELEGRAM_WEBHOOK_SECRET` (secrets, not committed).
3. Register the webhook once:
   `curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" -d url=https://<api>/api/integrations/telegram/webhook -d secret_token=$TELEGRAM_WEBHOOK_SECRET`
4. In the store admin open Settings > Integrations > Telegram > Connect and tap the link.
Details, commands, and the relay/webhook signature format: [docs/telegram.md](docs/telegram.md). Without the env vars the status endpoint reports `configured: false` with these steps.

## What it can and cannot do

* AI (shopper and admin) can search, prepare carts, fill addresses and draft config. It can **never** complete or initiate a payment unless the tenant has `aiCanCompletePayment` **and** uses our hosted Medusa. Telegram and MCP can never start payments at all.
* Sheet/Excel/CSV products are never written. Orders and stock go to our DB and, best effort, to separate `looq_*` tabs.

## Roadmap: multi-store hosting

The data model and tenant resolution already support many stores per deployment. The self-serve store builder, `<store>.looqstore.com` subdomains and the ₹199/month hosted plan are built and live. Still planned: custom domains on the hosted plan, and per-tenant quotas.

## Status

Tested in-process with mocked gateways: catalogue, sources (Google Sheets API mocked), auth, commerce, AI, Telegram, order modes, security. Runs end to end with the looq-store apps against the demo catalogue. Razorpay has taken real payments in production. Deployed on Cloudflare as four Workers (`looq-site`, `looq-storefront`, `looq-admin`, `looq-store-api`) with D1 and KV. Medusa, Stripe and Telegram are still mock-tested only.

What's next, and where you can help: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Open source under the [GNU AGPL-3.0](LICENSE). You can read, run, change and self-host it. If you run a modified version as a service for others, you must publish your changes under the same license.

Self-hosting is also how you use your own domain: the hosted service gives every store a looq subdomain (for example `yourstore.looqstore.com`).


The licence covers the code, not the name. **looq store**, the logo and
looqstore.com are not licensed with it: fork it freely, but call your fork
something else. See [TRADEMARK.md](TRADEMARK.md).
