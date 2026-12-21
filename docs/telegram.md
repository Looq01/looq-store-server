# Telegram, relay and outbound webhooks

Code: `src/integrations/*`, `src/routes/telegram.ts`, `migrations/0006_telegram.sql`. Tests: `tests/telegram.test.mjs` (`node --test`, Telegram is mocked, the real API is never called).

## 1. Set up the bot (once per platform)

1. In Telegram open **@BotFather** → `/newbot` → pick a name and a username (e.g. `looq_store_bot`). Copy the token.
2. Set the server environment (Workers: `wrangler secret put …`; Node: `.env`):
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC…          # from BotFather, never commit it
   TELEGRAM_BOT_USERNAME=looq_store_bot    # without @
   TELEGRAM_WEBHOOK_SECRET=<long random>   # e.g. openssl rand -hex 32
   ```
   All three are required. Without the secret the webhook rejects everything (it never fails open); without the token the admin UI shows `configured:false` plus these setup steps.
3. Point Telegram at the server (the `secret_token` makes Telegram send `X-Telegram-Bot-Api-Secret-Token`, which we compare in constant time):
   ```
   curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<your-api-host>/api/integrations/telegram/webhook" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
     -d "allowed_updates=[\"message\",\"callback_query\"]"
   ```
4. Daily summaries need a scheduler: Node runs a 5-minute timer automatically; on Workers add `[triggers] crons = ["*/10 * * * *"]` to `wrangler.toml` (the `scheduled` handler is already exported by `src/entry/worker.ts`).

## 2. Connect an admin (per store)

Admin panel → Integrations → Telegram → **Connect**. `POST /api/admin/integrations/telegram/link` returns a single-use code valid for 10 minutes and the deep link `https://t.me/<bot>?start=<code>`. Tapping it makes the chat belong to the admin who created the code (the store comes from the code, not the host). Only the SHA-256 of the code is stored. Several admins per store can connect; one chat can follow one store at a time (linking elsewhere moves it). Private chats only. If an admin is demoted/disabled the chat is unlinked on its next message.

Admin endpoints (all `access: "admin"`): `GET /api/admin/integrations/telegram` (TelegramStatus), `POST …/link`, `PUT …/prefs` (partial `NotifyPrefs`), `DELETE …/telegram` (alias `…/connection`), `POST …/test`.

Notification defaults: new order, payment, low stock and sync failures **on**; order status changes and the daily summary **off** (`dailySummary.hour` is 0–23 in IST). Payment messages come only from the `payment.received` event, never inferred from a status change. Low-stock and sync/mapping alerts are throttled to once per 6 h per product/message. Messages contain no customer PII.

## 3. Bot commands (linked chats only)

`/today` · `/sales` (7 days) · `/lowstock` · `/order <number>` · `/ship <number>` · `/cancel <number>` · `/stock <productId> <variantId> +5|-2|=10` · `/sync` · `/help`. Plain text goes to the admin assistant (page context `telegram`); "ship order 1001" style sentences are understood too. Unknown chats get a polite "link it from your admin panel". Per-chat rate limit: 20 messages/minute; input capped at 1000 chars with control characters stripped; all text is treated as data and HTML-escaped on the way out.

### Confirm flow (write actions)
Marking shipped/cancelled/delivered/processing, changing stock and saving an assistant-drafted product description never run directly. The bot replies with ✅ Confirm / ❌ Cancel buttons. The confirm token is stored hashed, bound to the chat **and** the Telegram user, expires after 10 minutes and works once; a different chat, user, an expired or already-used token is refused. Description drafts are saved as drafts (`draft:product_copy:<productId>` doc) and never published. Everything is written to `integration_audit` (actor `telegram:<userId>`).

### Payments
Payments can **never** be initiated, confirmed or recorded from Telegram. Messages like "pay …", "refund …", "mark as paid", "send payment link" (and `/pay`, `/refund`, …) get an explanation; there is no pending-action kind that could touch payments and `paid`/`refunded` are not settable statuses here.

## 4. Relay: external system → store admins

`POST /api/integrations/telegram/relay` with header `X-Relay-Key` and body `{ "text": "…", "title"?: "…", "source"?: "pos" }` pushes a message to all connected admins (30/min per store).

* `POST /api/admin/integrations/relay/key` (full admin only) creates or rotates the key; the response contains the key **once** (`lrk.<tenantId>.<secret>`), only a hash is stored, the old key stops working immediately. `GET /api/admin/integrations/relay` → `{ hasKey, keyHint?, webhookUrl? }`.

```
curl -X POST https://<api>/api/integrations/telegram/relay \
  -H "X-Relay-Key: lrk.t_abc.…" -H "content-type: application/json" \
  -d '{"text":"POS sync finished","source":"pos"}'
```

## 5. Outbound signed webhooks

`GET/POST /api/admin/integrations/webhooks`, `DELETE …/webhooks/:id`, `PUT /api/admin/integrations/relay {webhookUrl}` (single convenience webhook). Events: `order.created`, `order.status_changed`, `payment.received`, `stock.low`, `connector.failed`, `mapping.issue`. The signing secret (`whsec_…`) is returned once and stored AES-GCM encrypted. Up to 5 per store.

Each delivery is one POST (5 s timeout, redirects not followed, **no retries**; disabled after 20 consecutive failures; make your receiver idempotent on the payload `id`):
```
X-Looq-Event: order.created
X-Looq-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
{"id":"evt_…","type":"order.created","tenantId":"…","createdAt":"…","data":{"orderId":"…"}}
```
Verify with the **raw** body and reject if `|now − t| > 300` seconds (replay window 5 minutes):
```js
import { createHmac, timingSafeEqual } from "node:crypto";
export function verify(secret, header, rawBody, now = Date.now() / 1000) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (!m || Math.abs(now - Number(m[1])) > 300) return false;
  const want = createHmac("sha256", secret).update(`${m[1]}.${rawBody}`).digest();
  return timingSafeEqual(want, Buffer.from(m[2], "hex"));
}
```
SSRF protection: https only, no credentials, ports 443/8443 only, no localhost/`.internal`/`.local`/single-label hosts, no IPv6 literals, no private/loopback/link-local/CGNAT/reserved IPv4 (including `0x7f.1`/decimal forms, which `URL` normalises), no hostnames that embed IPs (`nip.io` style). The check runs at registration and again at delivery. A hostname that *resolves* to a private address cannot be detected without DNS in Workers/fetch; on Node run the server behind an egress firewall.

## 6. Storage (migration 0006)
`telegram_links` (hashed codes), `telegram_connections` (chat, username, prefs JSON, one chat ↔ one connection), `telegram_updates` (update_id idempotency, pruned after 3 days), `telegram_pending_actions` (hashed confirm tokens), `integration_audit` (no secrets), `relay_keys` (hash only), `outbound_webhooks` (secret encrypted with `SESSION_SECRET`). Every query filters by `tenant_id` except the two lookups that start from a secret (link code, chat id).
