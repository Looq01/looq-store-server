-- one row per sign-in (owners and shoppers), for the platform owner's dashboard. Seeded from the sessions still on file.
CREATE TABLE IF NOT EXISTS login_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_events_at ON login_events (at);
CREATE INDEX IF NOT EXISTS idx_login_events_tenant ON login_events (tenant_id, at);
INSERT INTO login_events (tenant_id, user_id, at) SELECT tenant_id, user_id, created_at FROM sessions;
