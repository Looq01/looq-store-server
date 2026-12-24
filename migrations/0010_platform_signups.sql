-- Self-serve sign-ups wait here until the owner confirms their email. Only then is the shop (tenant) created,
-- so an unconfirmed address never gets a live shop. A pending row reserves its subdomain until it expires (24 h).
CREATE TABLE IF NOT EXISTS platform_signups (
  token_hash TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  store_name TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_signups_email ON platform_signups (email);
CREATE INDEX IF NOT EXISTS idx_platform_signups_expires ON platform_signups (expires_at);
