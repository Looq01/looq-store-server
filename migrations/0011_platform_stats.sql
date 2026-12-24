-- Daily counters for platform analytics (e.g. how many contact-form messages arrived). Counts only, never content.
CREATE TABLE IF NOT EXISTS platform_stats (
  metric TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (metric, day)
);
