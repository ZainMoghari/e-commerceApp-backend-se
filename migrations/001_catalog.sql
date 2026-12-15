BEGIN;

ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS name varchar(100);
CREATE UNIQUE INDEX IF NOT EXISTS idx_variant_names_per_product
  ON product_variants(product_id, lower(name)) WHERE name IS NOT NULL;

CREATE TABLE IF NOT EXISTS variant_images (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant_id bigint NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  image_url text NOT NULL,
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  UNIQUE (variant_id, image_url),
  UNIQUE (variant_id, sort_order)
);

CREATE TABLE IF NOT EXISTS catalog_image_verifications (
  content_hash char(64) NOT NULL,
  context_hash char(64) NOT NULL,
  image_url text NOT NULL UNIQUE,
  PRIMARY KEY (content_hash, context_hash)
);

CREATE TABLE IF NOT EXISTS product_reviews (
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_catalog_products_category ON products(category_id, id);
CREATE INDEX IF NOT EXISTS idx_catalog_sales_day ON orders(created_at, id)
  WHERE status IN ('Pending', 'Processing', 'Completed')
    AND payment_status <> 'Failed'
    AND ((payment_method = 'Credit Card' AND payment_status = 'Paid')
      OR (payment_method = 'Cash on Delivery' AND status = 'Completed'));
CREATE INDEX IF NOT EXISTS idx_catalog_order_items_order ON order_items(order_id, product_id);

-- Old products can predate variants. Give them a default option without changing inventory.
INSERT INTO product_variants (product_id, price, stock, is_default, is_active, created_at)
SELECT p.id, p.price, COALESCE(p.stock, 0), true, true, now()
FROM products p
WHERE NOT EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id);

COMMIT;
