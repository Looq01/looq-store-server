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
  /** Allow `X-Tenant: slug` header to pick the tenant (dev only). */
  ALLOW_TENANT_HEADER?: string;
  /** Long random secret: signs tokens/CSRF and derives the key that encrypts stored credentials. REQUIRED in production. */
  SESSION_SECRET?: string;
  /** One-time bootstrap key for creating the first admin (POST /api/admin/bootstrap-admin) and platform signup. */
  ADMIN_KEY?: string;
  /** Comma separated allowed browser origins (CORS). "*" is never used with credentials. */
  CORS_ORIGINS?: string;
  /** "lax" (default) | "none" (cross-site static hosting; requires https) */
  COOKIE_SAMESITE?: string;
  /** "true"/"false"; default true unless NODE_ENV=development */
  COOKIE_SECURE?: string;
  /** Public URL of this API (used in email links + OAuth callback), e.g. https://api.looqstore.app */
  PUBLIC_API_URL?: string;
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

  // google (platform-level service account used for Sheets; share the sheet with its email)
  GOOGLE_SA_EMAIL?: string;
  GOOGLE_SA_PRIVATE_KEY?: string; // PEM, \n escapes allowed
  GSHEET_WEBHOOK_SECRET?: string;
  GSHEET_POLL_SECONDS?: string;

  // AI
  AI_PROVIDER?: string; // anthropic | openai | none (default none = demo engine)
  AI_API_KEY?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string; // openai-compatible endpoints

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
  /** Per-tenant daily cap for LLM calls (default 500 shopper, half for admin). */
  AI_DAILY_LIMIT?: string;
  NODE_ENV?: string;
}

export const isTrue = (v: string | undefined, def = false): boolean => (v == null || v === "" ? def : /^(1|true|yes|on)$/i.test(v));
export const listOf = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
