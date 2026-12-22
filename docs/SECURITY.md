# Security

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's private report instead: open the **Security** tab of
[looq-store-server](https://github.com/Mayank06711/looq-store-server/security), then **Report a vulnerability**. You'll get a reply within a few days,
and we'll credit you in the fix unless you'd rather stay anonymous.

Scope: `looq-store-server` — a multi-tenant, fetch-standard commerce API that runs on Cloudflare Workers (D1 + KV) and on Node (node:sqlite).
Regression tests for everything below: `tests/security.test.mjs` (part of `npm test`).

## Threat model

| Actor | Can | Must not be able to |
|---|---|---|
| Anonymous shopper / internet | browse, register, log in, place orders, contact, call webhooks | read another shopper's data or another store, bypass rate limits, make the server fetch internal URLs, plant script in the storefront, get mail sent in our name with their text |
| Logged-in customer | their own profile and orders | any `/api/admin/*`, other customers, other stores |
| Staff | read admin data, work orders/products | change where data comes from (`source/config`), mint MCP keys, set third-party ad scripts, manage users/auth (`requireFullAdmin`) |
| Store admin (owner) | everything in **their** store | touch another store; see another store's secrets |
| Another tenant | their own store | read/write this store's rows, Google Sheet, secrets, tokens |
| AI / Telegram bot / MCP client | propose carts and orders on behalf of a verified owner/shopper | **start, complete or mark paid any payment** — there is no such code path |
| Platform operator (`ADMIN_KEY`) | superuser on every tenant | (trusted; the key is long, header-only, constant-time compared) |

## Controls

**Authentication / sessions**
- Opaque random session token, only its SHA-256 is stored; rotated on login (no fixation); cookies `HttpOnly; Secure; SameSite` (Secure in non-dev).
- CSRF: double-submit token checked against the session on every mutating cookie-authenticated request. Bearer auth is only recognised for a real `Authorization: Bearer …` header (any other scheme next to a cookie still needs CSRF). Webhooks (`noCsrf`) authenticate with signatures/secrets instead.
- Passwords PBKDF2-SHA256 100 000 iterations (the Workers ceiling), per-user salt, constant-time compare, dummy hash for unknown e-mails (no timing/enumeration), per-account + per-IP lockout/rate limits, generic responses on register/reset.
- Verify / reset / OAuth tokens: random, SHA-256 stored, single use (atomic UPDATE), expiring; password reset revokes every session.
- `ADMIN_KEY` is accepted only in the `X-Admin-Key` header, compared in constant time, and ignored outside development if shorter than 16 chars.
- Google sign-in: `state` + PKCE + nonce + bind cookie, redirect targets restricted to same-site paths.

**Tenant isolation**
- Every query is parameterised and scoped by `tenant_id`; caches are keyed per tenant; order tokens/refs are per tenant (HMAC over tenant + order).
- The tenant comes from the host name. `X-Tenant` is honoured only if `ALLOW_TENANT_HEADER=true` **or** `NODE_ENV=development`, and the value must be a plain slug. The Node entry refuses to start in production with it on; on Workers simply never set it.
- A Google Sheet id can belong to one store only (the platform service account can read all shared sheets).

**Network / SSRF**
- Every server-side fetch of a tenant-supplied URL (file source, Medusa, outbound webhooks, image proxy) requires public https, rejects credentials in the URL, and validates **each redirect hop** (redirects are followed manually, max 5; Medusa refuses redirects).
- `isPrivateHost` parses IPv6 properly (IPv4-mapped `::ffff:7f00:1` in hex form, NAT64, 6to4, Teredo, link-local, ULA…), covers reserved IPv4 ranges, `.internal/.local/.localhost`, and DNS names that embed an IP (`nip.io`, `sslip.io`, …).
- Node entry additionally wraps `fetch` so that any host that **resolves** to a private address is refused (off in development or with `ALLOW_PRIVATE_FETCH=true`).
- Image proxy: host allow-list, size/type limits, redirects re-validated.

**Injection / output**
- SQL: bound parameters only. Headers: values come from validated data. CSV/Excel: cells starting with `= + - @ TAB CR` are prefixed with `'` (Sheet mirror, order export, CSV downloads), numbers like `+91 98765 43210` are left alone. Markdown/props: `javascript:`/`data:`/`vbscript:` targets are neutralised even when hidden by HTML entities or tabs; HTML is stripped. E-mail and Telegram messages are HTML-escaped.
- Assistant replies lose external markdown links (`[x](https://…)` becomes `x`), so a poisoned product description cannot make the assistant post a phishing link. Checkout `Idempotency-Key` values starting `chat:` are refused (that prefix is the chat-order ref namespace).
- The contact-form acknowledgement never contains the sender's text (it used to make us an open mail relay).
- XLSX reader: 50 MB uncompressed streaming cap (zip bombs), 25 MB download cap, row limits. Request bodies have per-route size caps.
- E-mail links (verify/reset) are built from configuration (`PUBLIC_API_URL` / `STOREFRONT_URL` / `BASE_DOMAIN`), never from the `Host` header outside development.

**Secrets**
- Tenant secrets (payment keys, Google client secret, webhook secrets, source credentials) are AES-256-GCM encrypted with a random 96-bit IV; never returned by the API, never logged. Key derives from `SESSION_SECRET`, which must be ≥ 32 chars outside development (the server answers 503 / refuses to start otherwise).
- Errors returned to clients carry a code and message only; no stack traces.

**Rate limiting / abuse**
- Per route + per IP, plus per account (login), per e-mail (register, contact), per tenant (checkout, chat orders, own-payment). Client IP: `CF-Connecting-IP` on Workers; on Node the socket peer, or `X-Forwarded-For` (right-most `TRUST_PROXY_HOPS` entry) only when `TRUST_PROXY=true`. Spoofed headers cannot rotate the limiter.

**HTTP**
- CORS is an exact allow-list (`CORS_ORIGINS`); `*` is never honoured (credentials are sent); localhost only in development; `Vary: Origin` always.
- `X-Content-Type-Options`, `X-Frame-Options: DENY`, CSP `default-src 'none'` on API responses, HSTS in production, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on anything authenticated, mutating, erroring or setting cookies.

**Payments**
- Totals are recomputed server-side from the catalogue. AI/Telegram/MCP code can only create unpaid proposals/orders; there is no tool or route there that sets a payment status.
- Razorpay (platform and per-tenant) and Stripe webhooks: HMAC signature required (constant-time), amount must equal the order total (missing amount is ignored), idempotent on event/payment id, Stripe 5-minute replay window, tenant resolved from the URL + stored secret (a webhook for tenant A can never touch tenant B's orders).

## NOT covered / residual risk

- **`ADMIN_KEY` is a cross-tenant superuser.** Treat it like a root password; rotate it; keep it out of browsers and CI logs.
- **Order tokens** are deterministic HMACs (no expiry, no per-token revocation). Rotating `SESSION_SECRET` invalidates all of them (and makes stored tenant secrets unreadable — re-enter them).
- **No AAD binding** in AES-GCM: a database writer could swap one tenant's ciphertext into another's row. Protect DB write access.
- **DNS rebinding TOCTOU** on Workers: hostnames are checked as text; Cloudflare's network blocks private ranges, but on Node rely on the resolve-and-check guard plus an egress firewall.
- **Account lockout is a DoS lever** by design (an attacker can lock a known e-mail for a while).
- **Logout is not CSRF-protected** (harmless: forces a sign-out only).
- Newsletter has no double opt-in. Third-party script/CSP settings (`ads`, `thirdpartySnippet`, `cspAllowlist`) are trusted input from a full admin.
- The shared Google-Sheet Apps Script webhook uses one platform-wide secret.
- Rate limits on Workers need the KV binding; without it they fall back to a per-isolate in-memory counter (weak).
- Sessions are not purged by a scheduled job; expired rows are only ignored.
- PBKDF2 at 100k is below current OWASP guidance (210k+) because of the Workers CPU/iteration cap; use long passwords/MFA at the edge if this matters.
- No MFA, no WAF/bot protection (use Cloudflare Turnstile/WAF), no audit-log shipping, no dependency scanning in CI.
- Admin error messages for the local-file connector may mention a file path (Node only, owner-visible).

## Production checklist

1. `NODE_ENV=production` (only the exact value `development` enables dev conveniences).
2. `SESSION_SECRET`: ≥ 32 random chars (`openssl rand -base64 48`). Store as a secret, never rotate casually.
3. `ADMIN_KEY`: ≥ 16 random chars, or leave unset once the first admin exists.
4. `CORS_ORIGINS`: exact storefront/admin origins (comma separated).
5. `STOREFRONT_URL`, `ADMIN_URL`, `PUBLIC_API_URL`, `BASE_DOMAIN`: set so e-mail links and payment return URLs are built from config.
6. **Never** set `ALLOW_TENANT_HEADER` (startup refuses it).
7. Node behind a proxy: `TRUST_PROXY=true` (+ `TRUST_PROXY_HOPS` = number of proxies you control) and make sure the proxy overwrites, not forwards, `X-Forwarded-For`. Directly exposed Node: leave it unset.
8. Workers: bind the KV namespace and D1; do not expose the Node entry as well.
9. Node: terminate TLS at the proxy; add an egress firewall that blocks RFC1918, link-local (169.254.0.0/16) and loopback from the server; don't set `ALLOW_PRIVATE_FETCH`.
10. Configure payment/webhook secrets per tenant; test webhooks with the provider's test mode first.
11. Keep `MAILER` configured with SPF/DKIM on the sending domain.
12. Back up the database; restrict who can write to it.
13. Run `npm run build && npm test` in CI; review `configProblems()` warnings at startup.

## Admin audit pass (admin side)

- Staff can no longer change `orderModes` (UPI id / payment link / gateway keys / chat numbers) through `PUT /api/admin/storefront` or the storefront import, nor create/edit/delete ad creatives; those are owner-only like the payment provider and ad config.
- Logo/favicon SVG screening is stricter (handlers after `/` or quotes, entity-obfuscated schemes, external `href`/`url()`/`@import`, `<a>`/`<use>`/`<image>`/animation elements).
- Admin actions (user create/role/disable, auth config, tenant settings, source config, payment provider, MCP keys, storefront/ads saves, logout-all) are written to `integration_audit` with channel `admin` (never secrets; secret fields are recorded as kept/set/removed). There is still no UI or shipping for this log.
- Expired sessions are now purged opportunistically on login.
- Relay webhook: an invalid URL no longer deletes the existing working relay webhook.
- Still open: no MFA, no per-account session list, `ADMIN_KEY` failed attempts only hit the per-IP limiter.
