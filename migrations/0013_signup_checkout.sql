-- Pay-first sign-up: a confirmed sign-up waits here (no shop, no subdomain) until its first payment is confirmed.
ALTER TABLE platform_signups ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE platform_signups ADD COLUMN google_sub TEXT;
ALTER TABLE platform_signups ADD COLUMN checkout_hash TEXT;
ALTER TABLE platform_signups ADD COLUMN rzp_subscription_id TEXT;
ALTER TABLE platform_signups ADD COLUMN plan_id TEXT;
ALTER TABLE platform_signups ADD COLUMN claim_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE platform_signups ADD COLUMN tenant_id TEXT;
CREATE INDEX IF NOT EXISTS platform_signups_checkout ON platform_signups (checkout_hash);
CREATE INDEX IF NOT EXISTS platform_signups_subscription ON platform_signups (rzp_subscription_id);
