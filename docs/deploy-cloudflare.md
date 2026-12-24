# Deploy Looq Store on Cloudflare (no servers to rent)

This guide puts the whole store product on Cloudflare, using the domain **looqstore.com** as the example. Swap in your own domain wherever you see it.

| Address | What lives there | Which Worker | Repo |
|---|---|---|---|
| `looqstore.com`, `www.looqstore.com` | marketing site | `looq-site` | looq-store (`apps/site`) |
| `api.looqstore.com` | platform API: sign-up, webhooks, health | `looq-store-api` | this repo |
| `acme.looqstore.com` (any shop) | the shop's storefront **and** its API | `looq-storefront` + `looq-store-api` | both |
| `acme-admin.looqstore.com` (any shop) | that shop's admin panel **and** its API | `looq-admin` + `looq-store-api` | both |

Everything runs as Cloudflare Workers. There is no machine to look after. Data lives in **D1** (a SQLite database) and **KV** (a small key-value cache used for rate limits).

## Why the admin is `acme-admin.looqstore.com` and not `admin.looqstore.com`

The server finds out *which shop* a request is for from the address in the browser (`acme.looqstore.com` means shop "acme"). A single `admin.looqstore.com` has no shop in it, so the API could not tell whose products to show. Using `<shop>-admin.looqstore.com` keeps the shop name in the address, and it still works with one wildcard DNS record and the free SSL certificate (a name like `admin.acme.looqstore.com` would need a paid certificate). The server treats `acme-admin.looqstore.com` as shop `acme` and never lets anyone register a shop name ending in `-admin`.

`admin.looqstore.com` and `api.looqstore.com` are reserved names: nobody can register a shop called "admin" or "api".

## What it costs

Rough monthly cost for a small launch. Prices checked on 22 Dec 2026; confirm on the linked pages.

| Item | Free plan | Paid plan ($5/month per account) | Source |
|---|---|---|---|
| Workers requests | 100,000 per day | 10 million per month, then $0.30 per million | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Static files (storefront, admin, site) | free and unlimited | free and unlimited | same page |
| D1 database | 5 million rows read and 100,000 rows written per day, 5 GB | 25 billion reads and 50 million writes per month included | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| KV | 1,000 writes per day | 1 million writes per month | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) |
| Domain | about $10 to $15 per year per domain, paid to the registrar | | |

**Recommendation: buy Workers Paid ($5/month) before real shops use it.** The free plan caps each request at 10 ms of CPU, which password hashing can exceed, and the API writes one KV key per request for rate limiting, so 1,000 writes a day runs out in minutes. The $5 covers every Worker on the account (the fashion app's Worker too). Expected total for the store product: **$5/month**, plus domain renewals. Heavy traffic adds about $0.30 per extra million requests.

## Before you start

* A free Cloudflare account and **looqstore.com added as a site** (steps 1 to 2 below).
* Node.js 20 or newer on your computer. Nothing else to install: every command below uses `npx wrangler`.
* This repo (`looq-store-server`) and the frontend repo (`looq-store`) cloned side by side.

## Step 1. Put the domain on Cloudflare

1. Log in at <https://dash.cloudflare.com> and click **Add a domain**. Enter `looqstore.com`, pick the **Free** plan.
2. Cloudflare shows two **nameservers** (like `ada.ns.cloudflare.com`). Open the place where you bought looqstore.com, find **Nameservers** (or **DNS**), choose "custom nameservers" and paste both. Save.
3. Wait until the Cloudflare dashboard says **Active** (minutes to a few hours).

## Step 2. DNS records (this is what makes shops appear automatically)

In the dashboard open **looqstore.com → DNS → Records** and add:

| Type | Name | Content | Proxy status |
|---|---|---|---|
| `A` | `*` | `192.0.2.1` | **Proxied** (orange cloud ON) |
| `A` | `api` | `192.0.2.1` | **Proxied** |

`192.0.2.1` is a placeholder address. Traffic never reaches it because the Worker answers first. The one `*` record makes `anything.looqstore.com` and `anything-admin.looqstore.com` work, so new shops need no DNS changes. The apex `looqstore.com` and `www` are created for you in Step 7. Leave any other records (such as email records later) alone.

## Step 3. Log in and get the code

```bash
cd looq-store-server
npm install
npx wrangler login        # opens a browser, click Allow
```

## Step 4. Create the database and cache

```bash
npx wrangler d1 create looq-store
npx wrangler kv namespace create KV
```

Each command prints an id. Then:

```bash
cp wrangler.toml.example wrangler.toml
```

Open `wrangler.toml` and paste the D1 id into `database_id = ""` and the KV id into `id = ""`. If your domain is not `looqstore.com`, search and replace `looqstore.com` everywhere in this file.

Create the tables (this applies every file in `migrations/` in order):

```bash
npx wrangler d1 migrations apply looq-store --remote
```

Answer `y` when asked.

## Step 5. Set the secrets

Secrets are stored encrypted by Cloudflare and never go in a file. Make two random strings:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Then run each line below; wrangler asks you to paste the value:

```bash
npx wrangler secret put SESSION_SECRET     # paste random string #1 (64 characters)
npx wrangler secret put ADMIN_KEY          # paste random string #2, keep it, you need it once
```

Optional ones come later (email, AI, Telegram, Razorpay, Google): see the sections at the end.

## Step 6. Build and deploy the API

```bash
npm run build
npx wrangler deploy
```

Check it:

```bash
curl https://api.looqstore.com/api/health
```

You should see `{"ok":true,"status":"ok",...}`. If you see `Could not resolve host`, the DNS record from Step 2 is missing or the nameservers are not active yet.

## Step 7. Deploy the three web apps

Follow the frontend guide: `looq-store/docs/deploy-cloudflare.md`. In short, from the `looq-store` folder:

```bash
npm install
npm run deploy:cf:storefront
npm run deploy:cf:admin
npm run deploy:cf:site
```

Those deploys also attach `looqstore.com`/`www.looqstore.com` (site), `*.looqstore.com` (storefront) and `*-admin.looqstore.com` (admin).

## Step 8. Check that routing works

Replace `acme` with a real shop after Step 9. Before that, the first two lines already tell you routing is correct (they answer with "tenant not found" in JSON, not a Cloudflare error page).

```bash
curl -i https://acme.looqstore.com/api/tenant/public            # JSON from the API
curl -i https://acme-admin.looqstore.com/api/tenant/public      # JSON from the API, same shop
curl -I https://acme.looqstore.com/                              # the storefront page (HTML)
curl -I https://acme-admin.looqstore.com/                        # the admin page (HTML)
curl -I https://looqstore.com/                                   # the marketing site
```

If an `-admin` address shows the storefront page instead of the admin page, or `/api/...` shows HTML, the route precedence is not what we expect. Open the dashboard under **Workers & Pages → looq-store-api → Settings → Domains & Routes** and make sure all routes from `wrangler.toml` are listed.

## Step 9. Create the first store

1. Set up email first (section "Email with Resend" below): the new owner must click a verification link in an email before the first sign-in.
2. With `PLATFORM_SIGNUP = "true"` (already in the example file) create the store:

```bash
curl -X POST https://api.looqstore.com/api/platform/tenants \
  -H "content-type: application/json" \
  -d '{"storeName":"Acme Studio","subdomain":"acme","email":"you@example.com","name":"Your Name","password":"a-long-password"}'
```

3. Open the link from the email, then sign in at `https://acme-admin.looqstore.com`. The shop itself is `https://acme.looqstore.com`.

`ADMIN_KEY` is only a one-time setup key for creating the first admin of a shop that has none (`POST /api/admin/bootstrap-admin`, used by the admin's "Set up this store" screen). Rotate it after setup.

The marketing site's "Start free" button points at `<admin>/signup`, but the admin app has no sign-up page yet, so self-serve sign-up needs a small UI before real customers can use it (see "Known gaps").

## Email with Resend (placeholder, do this when you have the key)

The server sends mail through Resend's HTTP API when `MAILER=resend`.

1. In Resend (<https://resend.com/domains>) add the domain **looqstore.com**. Resend shows 3 to 4 DNS records (SPF `TXT`, DKIM `TXT`/`CNAME`, optionally DMARC and `MX` for the `send.` subdomain). Add each in Cloudflare **DNS → Records** with the proxy **off** (grey cloud, "DNS only"). Click **Verify** in Resend.
2. In `wrangler.toml` set `MAILER = "resend"` and `MAIL_FROM = "Looq Store <hello@looqstore.com>"` (the address must be on the verified domain).
3. `npx wrangler secret put RESEND_API_KEY`, paste the key.
4. `npx wrangler deploy`.

Mail is sent for: store sign-up verification, password reset, and email verification. Nothing else needs email.

## AI assistant (any provider, including OpenRouter)

The assistant works with no key (a built-in "demo engine"). To use a real model set three variables and one secret:

```toml
# in wrangler.toml [vars]
AI_PROVIDER = "openai"                          # "openai", "openai-compatible", "openrouter", "groq" and "together" all mean the same: an OpenAI-style API
AI_BASE_URL = "https://openrouter.ai/api/v1"    # OpenAI itself: https://api.openai.com/v1 (the default)
AI_MODEL    = "openai/gpt-4o-mini"              # any model name that provider offers
```

```bash
npx wrangler secret put AI_API_KEY              # your OpenRouter or OpenAI key
npx wrangler deploy
```

Use `AI_PROVIDER = "anthropic"` for Claude directly. The same names work for every provider, so switching later means changing three values, not code. Free OpenRouter models change often and are rate-limited; a paid model costs a fraction of a cent per chat. Each store is capped at `AI_DAILY_LIMIT` model calls per day (default 500).

## Telegram, Razorpay, Google Sheets (optional)

| Feature | What to set | Where it points |
|---|---|---|
| Telegram order alerts | secrets `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, var `TELEGRAM_BOT_USERNAME`; then call `setWebhook` as in `docs/telegram.md` | `https://api.looqstore.com/api/integrations/telegram/webhook` |
| Razorpay | secrets `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | webhook `https://api.looqstore.com/webhooks/razorpay` |
| Google Sheets as the product list | secrets `GOOGLE_SA_EMAIL`, `GOOGLE_SA_PRIVATE_KEY` (service account) | owners share their sheet with that email |
| Google sign-in | add redirect URI `https://api.looqstore.com/api/auth/google/callback` in Google Cloud; secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` make it the platform default for every store | |
| Connect Google Sheet (OAuth + Picker) | secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`; var `GOOGLE_PICKER_API_KEY`; redirect URI `https://api.looqstore.com/api/google/sheets/callback`; run migration 0009 | see [google-sheets.md](google-sheets.md) |

The 10-minute cron in `wrangler.toml` sends the Telegram daily summaries; it costs nothing noticeable.

## How things are stored on Workers

* **Products and orders:** D1 (`DB`). Product lists themselves come from each owner's Google Sheet / CSV / Excel link and are cached in memory.
* **Rate limits and small counters:** KV (`KV`).
* **Images and uploads:** the server stores **no** uploaded files. Product images are links from the owner's sheet; the `/img` route fetches and resizes them on request. So **R2 is not needed**. If you later add file uploads, create a bucket (`npx wrangler r2 bucket create looq-store-files`) and add an `[[r2_buckets]]` binding; code for that does not exist yet.

## Updating later

```bash
git pull
npm run build
npx wrangler d1 migrations apply looq-store --remote   # only if new files appeared in migrations/
npx wrangler deploy
```

## Known gaps

* **Self-serve sign-up page:** the API exists (`POST /api/platform/tenants`), the admin app has no sign-up screen.
* **Admin live preview:** the storefront only accepts the preview from admin addresses listed in its build setting `VITE_ADMIN_ORIGIN`, which cannot match every `*-admin.looqstore.com` shop. Preview works only for shops whose admin address you list. Matching a wildcard needs a small change in the storefront source.
* **Stock counts across Workers:** the in-memory catalogue and stock locks are per Worker instance, so two buyers on different instances could briefly both buy the last item (see `docs/ARCHITECTURE.md`).
* **Wildcard route precedence** (`*-admin.looqstore.com` vs `*.looqstore.com`) is configured to be unambiguous but should be confirmed with the Step 8 checks after the first deploy.
