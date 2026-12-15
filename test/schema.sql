
-- Disposable integration-test schema.
-- Never run this fixture against the production database.

CREATE TABLE users (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(100) NOT NULL,
  email varchar(255) UNIQUE NOT NULL,
  password_hash varchar(255) NOT NULL,
  role varchar(20) DEFAULT 'customer'
    CHECK (role IN ('customer', 'admin')),
  address text,
  created_at timestamptz
);

CREATE TABLE categories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(150) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title varchar(150) NOT NULL,
  subtitle text NOT NULL,
  price decimal(10,2) NOT NULL CHECK (price >= 0),
  image text,
  stock int DEFAULT 0 CHECK (stock >= 0),
  category_id bigint REFERENCES categories(id) ON DELETE SET NULL,
  created_at timestamptz
);

CREATE TABLE product_images (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id int NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  image_url text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_product_images_product_id
  ON product_images(product_id);

CREATE UNIQUE INDEX idx_product_images_one_primary
  ON product_images(product_id)
  WHERE is_primary = true;

CREATE TABLE product_attributes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name varchar(150) NOT NULL,
  input_type varchar(20) NOT NULL
    CHECK (input_type IN ('text', 'select')),
  affects_stock boolean NOT NULL DEFAULT false,
  is_required boolean NOT NULL DEFAULT false,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, name),
  UNIQUE (id, product_id)
);

CREATE TABLE attribute_options (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attribute_id bigint NOT NULL
    REFERENCES product_attributes(id) ON DELETE CASCADE,
  value varchar(150) NOT NULL,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attribute_id, value),
  UNIQUE (id, attribute_id)
);

CREATE INDEX idx_attribute_options_attribute_id
  ON attribute_options(attribute_id);

CREATE TABLE product_variants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id int NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku varchar(150) UNIQUE,
  price decimal(10,2) NOT NULL CHECK (price >= 0),
  stock int NOT NULL DEFAULT 0 CHECK (stock >= 0),
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, product_id)
);

CREATE INDEX idx_product_variants_product_id
  ON product_variants(product_id);

CREATE UNIQUE INDEX idx_product_variants_one_default
  ON product_variants(product_id)
  WHERE is_default = true;

CREATE TABLE variant_attribute_values (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant_id bigint NOT NULL,
  attribute_id bigint NOT NULL,
  option_id bigint,
  custom_value text,
  product_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (variant_id, attribute_id),

  CHECK (
    (option_id IS NOT NULL AND custom_value IS NULL)
    OR
    (option_id IS NULL AND custom_value IS NOT NULL)
  ),

  FOREIGN KEY (attribute_id, product_id)
    REFERENCES product_attributes(id, product_id)
    ON DELETE CASCADE,

  FOREIGN KEY (variant_id, product_id)
    REFERENCES product_variants(id, product_id)
    ON DELETE CASCADE,

  FOREIGN KEY (option_id, attribute_id)
    REFERENCES attribute_options(id, attribute_id)
    ON DELETE CASCADE
);

CREATE INDEX idx_variant_attribute_values_variant_id
  ON variant_attribute_values(variant_id);

CREATE INDEX idx_variant_attribute_values_attribute_id
  ON variant_attribute_values(attribute_id);


CREATE TABLE cart_items (
  user_id int NOT NULL
    REFERENCES users(id) ON DELETE CASCADE,

  product_id int NOT NULL
    REFERENCES products(id) ON DELETE CASCADE,

  variant_id bigint NOT NULL,

  quantity int NOT NULL DEFAULT 1
    CHECK (quantity > 0),

  selected_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,

  PRIMARY KEY (user_id, variant_id),

  FOREIGN KEY (variant_id, product_id)
    REFERENCES product_variants(id, product_id)
    ON DELETE CASCADE
);


CREATE TABLE orders (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id int NOT NULL REFERENCES users(id),
  total decimal(12,2) NOT NULL CHECK (total >= 0),
  status varchar(20) DEFAULT 'Pending'
    CHECK (status IN ('Pending', 'Processing', 'Completed', 'Cancelled')),
  delivery_address text NOT NULL,
  payment_method varchar(30) DEFAULT 'Cash on Delivery',
  payment_status varchar(20) NOT NULL DEFAULT 'Pending',
  currency varchar(3) NOT NULL DEFAULT 'PKR',
  payment_reference text,
  created_at timestamptz
);

CREATE TABLE order_items (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id int NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id int REFERENCES products(id) ON DELETE SET NULL,
  variant_id bigint REFERENCES product_variants(id) ON DELETE SET NULL,
  name varchar(150) NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price decimal(10,2) NOT NULL CHECK (unit_price >= 0),
  variant_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE sessions (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash varchar(255) UNIQUE NOT NULL,
  created_at timestamptz,
  expires_at timestamptz NOT NULL
);

CREATE TABLE safepay_webhook_events (
  event_token varchar(255) PRIMARY KEY,
  event_type varchar(150) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
