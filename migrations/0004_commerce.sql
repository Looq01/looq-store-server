-- Commerce: orders (extra columns + items + events + counters), stock ledger metadata, newsletter, contact messages.
-- Base tables orders / stock_adjustments / carts / ad_stats come from 0001. SQLite dialect (D1 + node:sqlite).

-- orders: columns the platform needs beyond the original shape
ALTER TABLE orders ADD COLUMN total REAL NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'cod';
ALTER TABLE orders ADD COLUMN payment_ref TEXT;
ALTER TABLE orders ADD COLUMN request_hash TEXT;      -- sha256 of the checkout payload (idempotency key reuse with a different body is refused)
ALTER TABLE orders ADD COLUMN rzp_order_id TEXT;      -- Razorpay order id (webhook lookup; globally unique)
ALTER TABLE orders ADD COLUMN rzp_payment_id TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_tenant_status ON orders (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_email ON orders (tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_phone ON orders (tenant_id, phone);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_rzp ON orders (rzp_order_id) WHERE rzp_order_id IS NOT NULL;

-- per-tenant order number sequence (first number issued is 1001)
CREATE TABLE IF NOT EXISTS order_counters (
  tenant_id TEXT PRIMARY KEY,
  next INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  sku TEXT,
  title TEXT NOT NULL,
  variant_label TEXT,
  qty INTEGER NOT NULL,
  unit_price REAL NOT NULL,
  line_total REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (tenant_id, order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items (tenant_id, product_id);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- created | status_changed | payment | note
  from_status TEXT,
  to_status TEXT,
  actor TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (tenant_id, order_id, id);

-- stock ledger: SIGNED delta (a sale is negative); added to the product's base stock by the catalogue overlay
ALTER TABLE stock_adjustments ADD COLUMN product_id TEXT;
ALTER TABLE stock_adjustments ADD COLUMN variant_id TEXT;
ALTER TABLE stock_adjustments ADD COLUMN actor TEXT;
CREATE INDEX IF NOT EXISTS idx_stock_tenant_created ON stock_adjustments (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_order ON stock_adjustments (tenant_id, order_id);

CREATE INDEX IF NOT EXISTS idx_carts_updated ON carts (updated_at);

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  tenant_id TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, email)
);
CREATE INDEX IF NOT EXISTS idx_newsletter_created ON newsletter_subscribers (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS contact_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  subject TEXT,
  message TEXT NOT NULL,
  order_number TEXT,
  status TEXT NOT NULL DEFAULT 'new',   -- new | read | done
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contact_tenant_created ON contact_messages (tenant_id, created_at DESC);
