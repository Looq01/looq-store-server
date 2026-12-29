-- short-lived keys (one-time codes, lockouts, caches) move from Workers KV to D1: D1's free tier allows
-- 100,000 writes and 5,000,000 reads a day against KV's 1,000 writes and 100,000 reads
CREATE TABLE IF NOT EXISTS kv_store (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  exp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kv_store_exp ON kv_store (exp);
