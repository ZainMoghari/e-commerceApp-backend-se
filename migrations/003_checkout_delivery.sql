BEGIN;
SET LOCAL lock_timeout = '4s';

ALTER TABLE store_settings
  ADD COLUMN card_tax_rate_bps smallint NOT NULL DEFAULT 500 CHECK (card_tax_rate_bps BETWEEN 0 AND 10000),
  ADD COLUMN cod_tax_rate_bps smallint NOT NULL DEFAULT 1500 CHECK (cod_tax_rate_bps BETWEEN 0 AND 10000);

ALTER TABLE users ADD COLUMN phone varchar(30), ADD COLUMN last_order_number integer NOT NULL DEFAULT 0;

ALTER TABLE orders
  ADD COLUMN order_number integer CHECK (order_number > 0),
  ADD COLUMN delivery_phone varchar(30),
  ADD COLUMN delivery_notes varchar(500),
  ADD COLUMN refund_status text CHECK (refund_status IN ('Pending', 'Processing', 'Refunded', 'Manual review required')),
  ADD CONSTRAINT orders_customer_number_unique UNIQUE (user_id, order_number);
ALTER TABLE orders DROP CONSTRAINT orders_status_check, DROP CONSTRAINT orders_invoice_check;
UPDATE orders SET status = 'Out for Delivery' WHERE status = 'Shipped';
UPDATE orders o SET tracking = COALESCE((
  SELECT jsonb_agg(CASE WHEN event->>'status' = 'Shipped' THEN event || '{"status":"Out for Delivery"}' ELSE event END ORDER BY ordinality)
  FROM jsonb_array_elements(o.tracking) WITH ORDINALITY AS e(event, ordinality)
), '[]') WHERE tracking @> '[{"status":"Shipped"}]';
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('Pending', 'Processing', 'Ready for Delivery', 'Picked Up', 'Out for Delivery', 'Completed', 'Cancelled'));
ALTER TABLE orders ADD CONSTRAINT orders_invoice_check CHECK (
  (subtotal IS NULL AND delivery_fee IS NULL AND tax_rate_bps IS NULL AND tax_amount IS NULL)
  OR (subtotal IS NOT NULL AND delivery_fee IS NOT NULL AND tax_rate_bps IS NOT NULL AND tax_amount IS NOT NULL
      AND subtotal >= 0 AND delivery_fee >= 0 AND tax_rate_bps BETWEEN 0 AND 10000
      AND tax_amount = round(subtotal * tax_rate_bps / 10000, 2)
      AND total = subtotal + delivery_fee + tax_amount)
);

-- Release only still-held legacy reservations. Failed/cancelled orders already released theirs.
WITH released AS (
  SELECT coalesce(i.variant_id, old_default.id) AS variant_id, sum(i.quantity) AS quantity
  FROM orders o JOIN order_items i ON i.order_id = o.id
  LEFT JOIN product_variants old_default ON old_default.product_id = i.product_id AND old_default.is_default
    AND i.variant_id IS NULL AND i.variant_id_snapshot IS NULL
  WHERE o.payment_method = 'Credit Card' AND o.status = 'Pending' AND o.payment_status = 'Pending'
  GROUP BY coalesce(i.variant_id, old_default.id)
)
UPDATE product_variants v SET stock = v.stock + r.quantity FROM released r WHERE v.id = r.variant_id;

UPDATE products p SET stock = (
  SELECT coalesce(sum(v.stock), 0) FROM product_variants v WHERE v.product_id = p.id AND v.is_active
) WHERE EXISTS (
  SELECT 1 FROM order_items i JOIN orders o ON o.id = i.order_id
  WHERE i.product_id = p.id AND o.payment_method = 'Credit Card' AND o.status = 'Pending'
    AND o.payment_status = 'Pending'
);

UPDATE orders SET status = 'Cancelled', payment_status = 'Failed',
  tracking = tracking || jsonb_build_array(jsonb_build_object('status', 'Cancelled', 'at', now(), 'actorRole', 'system'))
WHERE payment_method = 'Credit Card' AND status = 'Pending' AND payment_status = 'Pending';

WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY user_id ORDER BY created_at NULLS LAST, id)::int AS number
  FROM orders WHERE payment_method = 'Cash on Delivery' OR payment_status = 'Paid'
)
UPDATE orders o SET order_number = numbered.number FROM numbered WHERE o.id = numbered.id;
UPDATE users u SET last_order_number = numbers.last
FROM (SELECT user_id, max(order_number) AS last FROM orders WHERE order_number IS NOT NULL GROUP BY user_id) numbers
WHERE u.id = numbers.user_id;

CREATE FUNCTION assign_customer_order_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_method IS DISTINCT FROM 'Cash on Delivery'
     AND (NEW.payment_method IS DISTINCT FROM 'Credit Card' OR NEW.payment_status IS DISTINCT FROM 'Paid') THEN
    RAISE EXCEPTION 'An order requires cash on delivery or verified card payment' USING ERRCODE = '23514';
  END IF;
  UPDATE users SET last_order_number = last_order_number + 1
    WHERE id = NEW.user_id RETURNING last_order_number INTO NEW.order_number;
  RETURN NEW;
END
$$;
CREATE TRIGGER orders_assign_customer_number BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION assign_customer_order_number();

CREATE FUNCTION protect_order_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.order_number, OLD.user_id, OLD.subtotal, OLD.delivery_fee, OLD.tax_rate_bps,
         OLD.tax_amount, OLD.total, OLD.currency, OLD.payment_method)
     IS DISTINCT FROM ROW(NEW.order_number, NEW.user_id, NEW.subtotal, NEW.delivery_fee, NEW.tax_rate_bps,
         NEW.tax_amount, NEW.total, NEW.currency, NEW.payment_method) THEN
    RAISE EXCEPTION 'A confirmed order invoice is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER orders_protect_invoice BEFORE UPDATE OF order_number, user_id, subtotal, delivery_fee,
  tax_rate_bps, tax_amount, total, currency, payment_method ON orders
  FOR EACH ROW WHEN (OLD.order_number IS NOT NULL) EXECUTE FUNCTION protect_order_invoice();

CREATE TABLE payment_attempts (
  id uuid PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'Creating' CHECK (status IN ('Creating', 'Pending', 'Paid', 'Failed', 'Cancelled', 'Expired')),
  provider_terminal boolean NOT NULL DEFAULT false,
  tracker text UNIQUE,
  checkout_url text,
  subtotal numeric(12,2) NOT NULL CHECK (subtotal >= 0),
  delivery_fee numeric(10,2) NOT NULL CHECK (delivery_fee >= 0),
  tax_rate_bps smallint NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  tax_amount numeric(12,2) NOT NULL CHECK (tax_amount = round(subtotal * tax_rate_bps / 10000, 2)),
  total numeric(12,2) NOT NULL CHECK (total = subtotal + delivery_fee + tax_amount),
  delivery_address text NOT NULL,
  delivery_phone varchar(30),
  delivery_notes varchar(500),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) > 0),
  order_id integer UNIQUE REFERENCES orders(id),
  refund_status text CHECK (refund_status IN ('Pending', 'Processing', 'Refunded', 'Manual review required')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '61 minutes'),
  CHECK ((status = 'Paid') = (order_id IS NOT NULL))
);
CREATE UNIQUE INDEX payment_attempts_one_live_tracker ON payment_attempts(user_id) WHERE NOT provider_terminal;

CREATE INDEX orders_confirmed_user_idx ON orders(user_id, created_at DESC, id DESC) WHERE order_number IS NOT NULL;
CREATE INDEX orders_sales_day_idx ON orders(created_at, id)
  WHERE order_number IS NOT NULL AND status <> 'Cancelled';

COMMIT;
