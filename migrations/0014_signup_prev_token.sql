-- the checkout link opened before the latest one keeps working (a mail scanner or a second click must not kill an open tab)
ALTER TABLE platform_signups ADD COLUMN prev_checkout_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_platform_signups_prev_checkout ON platform_signups (prev_checkout_hash);
