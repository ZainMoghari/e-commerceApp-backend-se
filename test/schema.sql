-- Fixture for a disposable local test database or schema.
CREATE TABLE users (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(100) NOT NULL,
  email varchar(255) UNIQUE NOT NULL,
  password_hash varchar(255) NOT NULL,
  role varchar(20) DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  address text,
  created_at timestamptz
);

CREATE TABLE products (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title varchar(150) NOT NULL,
  subtitle text NOT NULL,
  price decimal(10,2) NOT NULL CHECK (price >= 0),
  image text,
  stock int DEFAULT 0 CHECK (stock >= 0),
  created_at timestamptz
);

CREATE TABLE cart_items (
  user_id int REFERENCES users(id) ON DELETE CASCADE,
  product_id int REFERENCES products(id) ON DELETE CASCADE,
  quantity int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  PRIMARY KEY (user_id, product_id)
);

CREATE TABLE orders (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id int NOT NULL REFERENCES users(id),
  total decimal(12,2) NOT NULL CHECK (total >= 0),
  status varchar(20) DEFAULT 'Pending' CHECK (status IN ('Pending', 'Processing', 'Completed', 'Cancelled')),
  delivery_address text NOT NULL,
  payment_method varchar(30) DEFAULT 'Cash on Delivery',
  created_at timestamptz
);

CREATE TABLE order_items (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id int NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id int REFERENCES products(id) ON DELETE SET NULL,
  name varchar(150) NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price decimal(10,2) NOT NULL CHECK (unit_price >= 0)
);

CREATE TABLE sessions (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash varchar(255) UNIQUE NOT NULL,
  created_at timestamptz,
  expires_at timestamptz NOT NULL
);

