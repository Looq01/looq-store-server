-- Telegram / notifications / relay / outbound webhooks. Every row is tenant scoped.

-- one-time link codes: only the sha256 of the code is stored; 10-minute expiry, single use
CREATE TABLE IF NOT EXISTS telegram_links (
  code_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,              -- epoch seconds
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tg_links_user ON telegram_links (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_tg_links_exp ON telegram_links (expires_at);

-- a chat belongs to exactly one (tenant, admin); several admins per tenant are fine
CREATE TABLE IF NOT EXISTS telegram_connections (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  tg_username TEXT,
  prefs_json TEXT NOT NULL DEFAULT '{}',
  connected_at TEXT NOT NULL,
  last_summary_day TEXT,                    -- YYYY-MM-DD (IST) of the last daily summary
  PRIMARY KEY (tenant_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tg_conn_chat ON telegram_connections (chat_id);

-- update_id idempotency (Telegram retries); pruned opportunistically
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tg_updates_at ON telegram_updates (received_at);

-- confirm tokens for write actions; bound to chat + telegram user, short expiry, single use
CREATE TABLE IF NOT EXISTS telegram_pending_actions (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  tg_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tg_pending_exp ON telegram_pending_actions (expires_at);

-- who did what; never contains tokens, keys or secrets
CREATE TABLE IF NOT EXISTS integration_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_integration_audit_tenant ON integration_audit (tenant_id, id DESC);

-- one relay key per tenant (hash only; the key itself is shown once)
CREATE TABLE IF NOT EXISTS relay_keys (
  tenant_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rotated_at TEXT
);

-- outbound HMAC-signed webhooks; the signing secret is AES-GCM encrypted at rest
CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  events_json TEXT NOT NULL,
  label TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_webhooks_tenant ON outbound_webhooks (tenant_id);
