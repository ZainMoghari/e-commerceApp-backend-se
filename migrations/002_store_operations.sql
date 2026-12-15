BEGIN;
SET LOCAL lock_timeout = '4s';

CREATE TABLE IF NOT EXISTS store_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  store_name varchar(100) NOT NULL DEFAULT 'Hyper Shop',
  delivery_name varchar(100) NOT NULL DEFAULT 'Hyper Delivery',
  address varchar(500) NOT NULL DEFAULT 'D17 Markaz, Reliance Gold Building, Islamabad, Pakistan',
  phone varchar(30),
  working_hours varchar(250),
  delivery_fee numeric(10,2) NOT NULL DEFAULT 200 CHECK (delivery_fee >= 0)
);
INSERT INTO store_settings (id) VALUES (true) ON CONFLICT DO NOTHING;

ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_active boolean NOT NULL DEFAULT true;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('customer', 'admin', 'delivery'));

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS subtotal numeric(12,2),
  ADD COLUMN IF NOT EXISTS delivery_fee numeric(10,2),
  ADD COLUMN IF NOT EXISTS tax_rate_bps smallint,
  ADD COLUMN IF NOT EXISTS tax_amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS delivery_staff_id integer REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS tracking jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS refund_review_required boolean NOT NULL DEFAULT false;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('Pending', 'Processing', 'Ready for Delivery', 'Shipped', 'Completed', 'Cancelled'));
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_invoice_check;
ALTER TABLE orders ADD CONSTRAINT orders_invoice_check CHECK (
  (subtotal IS NULL AND delivery_fee IS NULL AND tax_rate_bps IS NULL AND tax_amount IS NULL)
  OR (subtotal IS NOT NULL AND delivery_fee IS NOT NULL AND tax_rate_bps IS NOT NULL AND tax_amount IS NOT NULL
      AND subtotal >= 0 AND delivery_fee >= 0 AND tax_amount >= 0
      AND ((payment_method = 'Credit Card' AND tax_rate_bps = 500)
        OR (payment_method = 'Cash on Delivery' AND tax_rate_bps = 1500))
      AND tax_amount = round(subtotal * tax_rate_bps / 10000, 2)
      AND total = subtotal + delivery_fee + tax_amount)
);
CREATE INDEX IF NOT EXISTS idx_orders_delivery_staff ON orders(delivery_staff_id, id)
  WHERE delivery_staff_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_catalog_paid_orders_new ON orders(created_at, id)
  WHERE status IN ('Pending', 'Processing', 'Ready for Delivery', 'Shipped', 'Completed')
    AND payment_status <> 'Failed'
    AND ((payment_method = 'Credit Card' AND payment_status = 'Paid')
      OR (payment_method = 'Cash on Delivery' AND status = 'Completed'));

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS image_snapshot text,
  ADD COLUMN IF NOT EXISTS variant_id_snapshot bigint;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS body varchar(1500);

COMMIT;
