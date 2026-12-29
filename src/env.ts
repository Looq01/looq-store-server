/** Bindings + variables. On Workers they arrive as the `env` argument; on Node they are copied from process.env. */
export interface Env {
  // Cloudflare bindings (absent on Node)
  DB?: D1Database;
  KV?: KVNamespace;

  // core
  /** Base domain for subdomain tenants, e.g. "looqstore.app" (acme.looqstore.app -> tenant "acme"). */
  BASE_DOMAIN?: string;
  /** Tenant used when no subdomain matches (local dev / single-store installs). */
  DEFAULT_TENANT?: string;
  /** Allow `X-Tenant: slug` header to pick the tenant. Default: only when NODE_ENV=development. Never enable it in production. */
  ALLOW_TENANT_HEADER?: string;
  /** Node only: "true" when a reverse proxy you control sits in front; then X-Forwarded-For / X-Forwarded-Proto are used. Default false. */
  TRUST_PROXY?: string;
  /** Node only: how many proxies append to X-Forwarded-For (default 1). The client IP is taken that many entries from the right. */
  TRUST_PROXY_HOPS?: string;
  /** Node only: "true" disables the DNS-level egress guard (outbound fetches to private/loopback addresses are blocked otherwise). */
  ALLOW_PRIVATE_FETCH?: string;
  /** Long random secret: signs tokens/CSRF and derives the key that encrypts stored credentials. REQUIRED in production. */
  SESSION_SECRET?: string;
  /** One-time bootstrap key for creating the first admin (POST /api/admin/bootstrap-admin) and platform signup. */
  ADMIN_KEY?: string;
  /** Password of the platform owner's dashboard (username "system_admin"); at least 20 characters. Unset = dashboard off. */
  SYSTEM_ADMIN_PASSWORD?: string;
  /** Comma separated allowed browser origins (CORS). "*" is never used with credentials. */
  CORS_ORIGINS?: string;
  /** "lax" (default) | "none" (cross-site static hosting; requires https) */
  COOKIE_SAMESITE?: string;
  /** "true"/"false"; default true unless NODE_ENV=development */
  COOKIE_SECURE?: string;
  /** Public URL of this API (used in email links + OAuth callback), e.g. https://api.looqstore.app */
  PUBLIC_API_URL?: string;
  SITE_URL?: string;
  CONTACT_TO?: string; // comma-separated team inboxes for the looqstore.com contact form // marketing site, e.g. https://looqstore.com (sign-up link errors land here)
  /** Public URL of the storefront for email links; {slug} is replaced by the tenant slug. */
  STOREFRONT_URL?: string;
  /** Public URL of the admin app; {slug} replaced. */
  ADMIN_URL?: string;
  /** "true" enables POST /api/platform/tenants (self-serve store creation). */
  PLATFORM_SIGNUP?: string;

  // default tenant source (dev convenience; real tenants store their source in the DB)
  DEFAULT_SOURCE?: string; // demo | csv | excel | gsheet | medusa
  DEFAULT_SOURCE_URL?: string; // csv/xlsx URL, or sheet URL
  DEFAULT_SOURCE_PATH?: string; // node only: local .csv/.xlsx path
  DATABASE_PATH?: string; // node sqlite file, default ./data/looq.sqlite

  // mail
  MAILER?: string; // console (default) | resend
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string; // default reply-to for platform mail (e.g. support@looqstore.com)

  // google (platform-level service account used for Sheets; share the sheet with its email)
  GOOGLE_SA_EMAIL?: string;
  GOOGLE_SA_PRIVATE_KEY?: string; // PEM, \n escapes allowed
  /** Platform-wide Google OAuth client: "Connect Google Sheet" (drive.file) and, unless a store brings its own, Google sign-in. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Browser API key for the Google Picker (public by design; restrict it to your domains in Google Cloud). */
  GOOGLE_PICKER_API_KEY?: string;
  /** Google Cloud project NUMBER (Picker appId). Optional: defaults to the digits before the first "-" of GOOGLE_CLIENT_ID. */
  GOOGLE_PROJECT_NUMBER?: string;
  GSHEET_WEBHOOK_SECRET?: string;
  GSHEET_POLL_SECONDS?: string;

  // AI
  AI_PROVIDER?: string; // anthropic | openai | none (default none = demo engine)
  AI_API_KEY?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string; // openai-compatible endpoints
  /** Cloudflare Workers AI binding (wrangler.toml [ai]); answers the looqstore.com onboarding chat. Absent on Node: the chat falls back to keyword answers. */
  AI?: { run(model: string, input: unknown): Promise<unknown> };

  // telegram
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;

  // misc
  IMAGE_HOST_ALLOWLIST?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  /** Webhook secret for platform Razorpay (POST /webhooks/razorpay). Unset => 503 not configured. */
  RAZORPAY_WEBHOOK_SECRET?: string;
  /** Hosted-plan billing (shop owners pay the platform). Separate keys on purpose: RAZORPAY_KEY_* can be offered at shop checkouts. */
  BILLING_ENABLED?: string;
  BILLING_RAZORPAY_KEY_ID?: string;
  BILLING_RAZORPAY_KEY_SECRET?: string;
  BILLING_RAZORPAY_WEBHOOK_SECRET?: string;
  /** Monthly price in paise (default 19900 = Rs 199) and free-trial days (default 7). */
  BILLING_PRICE_PAISE?: string;
  BILLING_TRIAL_DAYS?: string;
  /** Comma-separated shop slugs that never need a plan (default "demo"). */
  BILLING_EXEMPT?: string;
  /** Per-tenant daily cap for LLM calls (default 500 shopper, half for admin). */
  AI_DAILY_LIMIT?: string;
  /** "true" keeps the mock card gateway available in production (demos only). */
  ALLOW_MOCK_PAYMENTS?: string;
  NODE_ENV?: string;
}

export const isTrue = (v: string | undefined, def = false): boolean => (v == null || v === "" ? def : /^(1|true|yes|on)$/i.test(v));
export const listOf = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Minimum length of SESSION_SECRET outside development. */
export const MIN_SECRET_LENGTH = 32;
/** Minimum length of ADMIN_KEY outside development (shorter keys are ignored). */
export const MIN_ADMIN_KEY_LENGTH = 16;
/** Misconfigurations of a non-development deployment (the Node entry refuses to boot on `fatal` when NODE_ENV=production). */
export function configProblems(env: Env): { fatal: string[]; warn: string[] } {
  const fatal: string[] = [], warn: string[] = [];
  if (env.NODE_ENV === "development") return { fatal, warn };
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < MIN_SECRET_LENGTH) fatal.push(`SESSION_SECRET must be a random string of at least ${MIN_SECRET_LENGTH} characters`);
  if (isTrue(env.ALLOW_TENANT_HEADER)) fatal.push("ALLOW_TENANT_HEADER=true lets any caller pick any store with an X-Tenant header; remove it");
  if (env.ADMIN_KEY && env.ADMIN_KEY.length < MIN_ADMIN_KEY_LENGTH) warn.push(`ADMIN_KEY is shorter than ${MIN_ADMIN_KEY_LENGTH} characters and is ignored`);
  if (!listOf(env.CORS_ORIGINS).length) warn.push("CORS_ORIGINS is empty: no browser origin can call the API with credentials");
  if (!env.STOREFRONT_URL && !env.BASE_DOMAIN && !env.PUBLIC_API_URL) warn.push("none of STOREFRONT_URL / BASE_DOMAIN / PUBLIC_API_URL is set: e-mail links cannot be built, so no verification or reset mail is sent");
  if (!env.DB && !isTrue(env.TRUST_PROXY)) warn.push("TRUST_PROXY is not true: clients behind a reverse proxy all share one rate-limit bucket (set it when a proxy you control is in front)");
  return { fatal, warn };
}
