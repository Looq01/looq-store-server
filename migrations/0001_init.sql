-- Looq Store platform schema (SQLite dialect; works on Cloudflare D1 and node:sqlite).
CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',   -- source, flags (aiEnabled, mcpEnabled, aiCanCompletePayment…), shipping, credentials (encrypted fields)
  created_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL DEFAULT 'customer',     -- customer | staff | admin
  password_hash TEXT,
  provider TEXT NOT NULL DEFAULT 'password', -- password | google
  google_sub TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,   -- epoch seconds
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, email)
);
CREATE INDEX idx_users_tenant_role ON users (tenant_id, role);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,                  -- sha256 of the opaque session id
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (tenant_id, user_id);

-- single-use tokens: email verification, password reset, telegram link codes, oauth state
CREATE TABLE one_time_tokens (
  id_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT,
  kind TEXT NOT NULL,
  data_json TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  number TEXT NOT NULL,
  user_id TEXT,
  email TEXT,
  phone TEXT,
  status TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  idempotency_key TEXT,
  data_json TEXT NOT NULL,                   -- full Order (PII!) – only admin + token holders can read
  mirrored INTEGER NOT NULL DEFAULT 0,       -- 1 = written to the owner's sheet/file tabs
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, number)
);
CREATE UNIQUE INDEX idx_orders_idem ON orders (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_orders_tenant_created ON orders (tenant_id, created_at DESC);
CREATE INDEX idx_orders_user ON orders (tenant_id, user_id);

-- stock is never written into the owner's product rows: sold units are tracked here and subtracted from the sheet value
CREATE TABLE stock_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  variant_key TEXT NOT NULL,                 -- product handle + ":" + variant id
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  order_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_stock_tenant_variant ON stock_adjustments (tenant_id, variant_key);

CREATE TABLE carts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- generic per-tenant JSON documents: storefront config, ads config, creatives, auth config, mapping versions, subscribers, sponsored flags…
CREATE TABLE docs (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE ad_stats (
  tenant_id TEXT NOT NULL,
  ad_id TEXT NOT NULL,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, ad_id)
);
