-- First payment is now a one-time Razorpay Order (card / UPI / QR succeed instantly); recurring auto-renew is optional afterwards.
-- Existing rows keep renewal_mode = 'auto' (they were created through a Razorpay Subscription), so they keep renewing untouched.

-- auto   = a card / UPI AutoPay mandate renews the shop every month (Razorpay Subscription)
-- manual = the owner pays one month at a time (one-time Order, usually from an e-mailed pay-again link)
ALTER TABLE billing_subscriptions ADD COLUMN renewal_mode TEXT NOT NULL DEFAULT 'auto';
-- end of the period paid with one-time Orders (unix seconds); access also gets the grace days after it
ALTER TABLE billing_subscriptions ADD COLUMN paid_until INTEGER;
-- the latest one-time Order created for this shop
ALTER TABLE billing_subscriptions ADD COLUMN rzp_order_id TEXT;

-- Pay-first sign-up: the one-time Order, and the payment that settled it (set only after Razorpay confirmed it)
ALTER TABLE platform_signups ADD COLUMN rzp_order_id TEXT;
ALTER TABLE platform_signups ADD COLUMN paid_payment_id TEXT;
ALTER TABLE platform_signups ADD COLUMN paid_amount INTEGER;
CREATE INDEX IF NOT EXISTS idx_platform_signups_order ON platform_signups (rzp_order_id);

-- One row per settled one-time payment. The PRIMARY KEY makes applying a payment idempotent (verify, webhook and retries can all race).
CREATE TABLE IF NOT EXISTS billing_payments (
  payment_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  order_id TEXT,
  amount INTEGER NOT NULL,           -- minor units (paise)
  currency TEXT NOT NULL,
  period_end INTEGER NOT NULL,       -- the shop is paid until this moment after this payment
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_payments_tenant ON billing_payments (tenant_id);
