-- Daily LLM call counters per store (cost guard). Was a KV counter; KV allows only 1,000 writes a day on the Workers free plan.
CREATE TABLE IF NOT EXISTS ai_usage (
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, kind, day)
);
