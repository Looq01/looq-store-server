-- Per-store Google account connection for "Connect Google Sheet" (OAuth, drive.file scope + Picker).
-- The refresh token is AES-GCM encrypted (key derived from SESSION_SECRET with HKDF, bound to the tenant id); it never leaves the server.
CREATE TABLE IF NOT EXISTS google_connections (
  tenant_id TEXT PRIMARY KEY,
  google_email TEXT,
  refresh_token_enc TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
