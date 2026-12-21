-- Auth: lookup indexes only (users/sessions/one_time_tokens tables come from 0001).
CREATE INDEX IF NOT EXISTS idx_users_google ON users (tenant_id, google_sub);
CREATE INDEX IF NOT EXISTS idx_ott_user_kind ON one_time_tokens (tenant_id, user_id, kind);
CREATE INDEX IF NOT EXISTS idx_ott_expires ON one_time_tokens (expires_at);
