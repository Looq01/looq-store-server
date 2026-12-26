-- Hosted-plan billing: the shop owner pays looq store (Razorpay Subscriptions, card or UPI AutoPay).
-- Only used when BILLING_ENABLED is on; self-hosted installs never touch these tables.

-- One row per shop. The PRIMARY KEY is the lock: only one subscription can be in creation per shop at a time.
CREATE TABLE IF NOT EXISTS billing_subscriptions (
  tenant_id TEXT PRIMARY KEY,
  rzp_subscription_id TEXT UNIQUE,
  plan_id TEXT,
  status TEXT NOT NULL,              -- creating | created | authenticated | active | pending | halted | cancelled | completed | expired
  trial_ends_at INTEGER,             -- set once: a shop gets one free trial
  current_end INTEGER,               -- end of the paid period, as Razorpay reports it
  paid_count INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL DEFAULT 0,  -- when the stored snapshot was fetched from Razorpay; an older fetch never overwrites a newer one
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Webhook de-duplication (x-razorpay-event-id). Razorpay retries, so the same event can arrive more than once.
CREATE TABLE IF NOT EXISTS billing_events (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);

-- Small platform values, e.g. the Razorpay plan id per key + price.
CREATE TABLE IF NOT EXISTS billing_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
