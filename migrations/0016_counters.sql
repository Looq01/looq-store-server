-- small expiring counters (onboarding chat limits): D1 has far more free writes a day than KV
CREATE TABLE IF NOT EXISTS counters (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  exp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS counters_exp ON counters (exp);
