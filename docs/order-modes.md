# Order modes

A store can take orders in three ways (`StorefrontConfig.orderModes`, edited with `PUT /api/admin/storefront`, read publicly with `GET /api/storefront`). looq never handles the money for chat / own-payment orders: it only records the order so the owner sees it in admin + Telegram.

| Mode | What happens | Server involved |
|---|---|---|
| `hosted` | Platform checkout (cod / mock / platform Razorpay). The only mode for Medusa and hosted-Medusa stores (forced on read, enabling the others is refused with `order_modes_hosted_only`). | existing `/api/checkout` |
| `chat` | The browser builds a WhatsApp / Telegram message from `template`. Optionally the browser also calls `POST /api/orders/chat` so the order shows in admin. | optional |
| `ownPayment` | The owner's own gateway: `upi` (upi:// intent), `link` (hosted payment link), `razorpay`, `stripe`. | `razorpay`/`stripe` only |

## Config validation (PUT /api/admin/storefront → `orderModes`)
- WhatsApp number `^\d{8,15}$` (digits, country code, no `+`); Telegram username `^[A-Za-z0-9_]{5,32}$` (no `@`).
- `template` (1-2000 chars) and `confirmation` (0-2000): control chars stripped (newline/tab kept), only these placeholders: `{{store_name}} {{order_ref}} {{items}} {{total}} {{customer_name}} {{customer_phone}} {{customer_address}} {{note}} {{order_link}}`. Unknown ones are rejected by name.
- `collect.*` is `required | optional | off`.
- `upiId` `^[\w.\-]{2,256}@[A-Za-z]{2,64}$`; `paymentLink` https only; `publishableKey` is `rzp_(test|live)_…` for Razorpay, `pk_(test|live)_…` for Stripe, and anything that looks like a secret (`sk_`, `rk_`, `whsec_`, contains `secret`) is rejected.
- Chat enabled ⇒ at least one channel enabled with a valid number/username. At least one mode must stay enabled. `ownPayment.enabled` needs a provider and its id/link/key.
- `ownPayment.secretConfigured` is server-controlled: ignored in the PUT, computed from the secrets store.

## Endpoints
**`POST /api/orders/chat`** (public, tenant, 10/min/IP, body ≤ 8 KB)
`{ref, items:[{handle|productId, variantId?, qty}], customer:{name?,phone?,address?,note?}, channel:"whatsapp"|"telegram"|"upi"|"link", total?}` → `201 {ref, orderNumber, token, total, currency}` (`total` is the **server** total; use it for UPI `am=`).
- Prices, availability and shipping are recomputed from the catalogue; `total` and any client price are ignored. Unknown/inactive item or not enough stock ⇒ 409, ambiguous variant ⇒ 422.
- Channel must be enabled (`409 order_mode_disabled` otherwise). Fields the owner set to `off` are not stored. Text is sanitised (HTML/control chars stripped).
- Recorded as `payment_method` `chat` (WhatsApp/Telegram) / `upi` / `link`, status `pending`, payment `unpaid` ("awaiting payment" = pending + unpaid + one of those methods). Emits `order.created` (Telegram notifies the owner). Mirrored to the owner's sheet like any order.
- **Stock is not reserved** for chat orders: the shopper may never send the message. Stock only moves for hosted checkout.
- Idempotent on `ref` (stored as `idempotency_key = "chat:<ref>"`): the same body replays `200` with the same number/token; a different body with the same ref ⇒ `409 ref_conflict` and no token (a guessed ref reveals nothing). Admin search (`?q=`) finds orders by ref.
- The storefront must treat any failure as non-fatal (WhatsApp/Telegram still opens).

**`POST /api/orders/own-payment`** (public, 10/min/IP) body `{ref, items, customer, successUrl?, cancelUrl?}`. Requires `ownPayment` enabled with provider `razorpay`/`stripe` and the secret saved, else `409 order_mode_disabled` / `503 payment_not_configured`.
Creates the order (`own_razorpay` / `own_stripe`, pending/unpaid) and the gateway order with the **owner's** keys for the recomputed total; nothing is stored if the gateway call fails (retry with the same ref).
- Razorpay → `{ref, orderNumber, token, total, currency, provider:"razorpay", keyId, razorpayOrderId, amount}` (open Razorpay Checkout with `keyId` + `razorpayOrderId`).
- Stripe → `{…, provider:"stripe", url, sessionId}` (redirect to `url`). `successUrl`/`cancelUrl` are only honoured for the storefront's own origin.

**`GET|PUT /api/admin/payments/provider`** (owner only, not staff)
`PUT {provider, publishableKey?, secretKey?, webhookSecret?}` (`""` removes a secret, omitted keeps it). `provider`/`publishableKey` are written to the storefront config (same validation); secrets are AES-GCM encrypted (`src/crypto`, key `SESSION_SECRET`) in doc `payments:own`, bound to the provider they were saved for (switching provider drops them), write-only. `GET` → `{provider, publishableKey, secretConfigured}`.
Secret formats: Razorpay key secret `[A-Za-z0-9]{10,64}`, webhook secret 8-256 visible chars; Stripe `sk_|rk_(test|live)_…`, webhook `whsec_…`.

**`POST /webhooks/tenant-payments/:tenantId/:provider`** (`razorpay` | `stripe`) — the owner pastes this URL (with the platform's public API origin) into their own Razorpay / Stripe dashboard together with their webhook secret.
- No webhook secret saved ⇒ `503 not configured`. Razorpay: `X-Razorpay-Signature` = HMAC-SHA256 hex of the raw body. Stripe: `Stripe-Signature: t=…,v1=…` = HMAC-SHA256 hex of `t.body`, 5-minute tolerance (older/future ⇒ 401). Constant-time compares.
- Events handled: Razorpay `payment.captured`, `order.paid`, `payment.failed`; Stripe `checkout.session.completed` (only when `payment_status=paid`), `…async_payment_succeeded`, `…async_payment_failed`. Everything else ⇒ `200 {ignored}` (no retry storms).
- Isolation: the order is looked up by `tenant_id = :tenantId` **and** must be an own-payment order of the same provider with the same gateway order id and the same amount/currency; otherwise it is ignored. The secret used is the path tenant's own.
- Idempotent: `markPaid` runs once, `payment.received` is emitted once (`duplicate:true` on replays). A failure event never un-pays a paid order.

## Admin
Chat/UPI/link/own-gateway orders appear in `GET /api/admin/orders` like any order. `PATCH /api/admin/orders/:id/status` for these (owner-managed) methods allows skipping ahead: `pending → paid|processing|shipped|delivered|cancelled`, `paid → processing|shipped|delivered|cancelled|refunded`, `processing → shipped|delivered|…` (hosted orders keep the strict flow). Marking `paid` is the owner's explicit payment confirmation and emits `payment.received` once (Telegram "Payment received"). Delivered/shipped never imply payment.

## Not covered
Real Razorpay / Stripe calls are mocked in `tests/ordermodes.test.mjs`. There is no client-side Razorpay signature verify endpoint for the owner's keys: the webhook is the source of truth for "paid".
