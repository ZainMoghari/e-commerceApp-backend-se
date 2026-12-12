# Hyper Shop API

Hyper Shop is a semester-project store for a Flutter client. The API uses Node.js, Express, TypeScript and PostgreSQL through `pg`. Aiven hosts the shared database. DBeaver can inspect it, Postman can exercise the API, and Vercel is the deployment target.

## Set up the backend

Use Node.js 22 or later and npm. Run these commands from the backend directory in PowerShell.

```powershell
npm.cmd ci
Copy-Item .env.example .env
```

Fill in `.env` with the host, port, database name, username and password from your Aiven PostgreSQL connection information. The database name for this project is `ecommerce_db`. Download its CA certificate from Aiven and point `DB_SSL_CA_PATH` at the PEM file. The TLS connection validates the CA and the hostname, so use the hostname shown by Aiven.

| Variable | Value |
| --- | --- |
| `PORT` | Local API port, defaults to `3000` |
| `DB_HOST`, `DB_PORT` | Aiven PostgreSQL hostname and port |
| `DB_NAME` | `ecommerce_db` |
| `DB_USER`, `DB_PASSWORD` | Aiven PostgreSQL credentials |
| `DB_SSL_CA_PATH` | Path to the PEM CA certificate, resolved from the working directory if relative |
| `DB_SSL_CA_BASE64` | Base64 encoding of the contents of the PEM file, takes precedence over the path |
| `SESSION_TTL_HOURS` | Whole hours, defaults to `24` |
| `CORS_ORIGINS` | Comma-separated browser origins with no trailing slash. When omitted, local development allows loopback browser origins |

Run `npm.cmd run db:inspect` to list the six tables' columns and constraints in the current PostgreSQL schema. It reads schema metadata in a read-only transaction. Compare the output to the project schema described below. The API starts against the existing tables.

| Table | Expected keys and columns |
| --- | --- |
| `users` | Identity PK `id`, unique `email`, `name`, `password_hash`, `role` (customer/admin), `address`, `created_at` |
| `products` | Identity PK `id`, `title`, `subtitle`, nonnegative `price` (10,2) and `stock`, `image`, `created_at` |
| `cart_items` | Composite PK `user_id, product_id` with cascading foreign keys, positive `quantity` |
| `orders` | Identity PK `id`, `user_id` FK, nonnegative `total` (12,2), `status`, `delivery_address`, `payment_method`, `created_at` |
| `order_items` | Identity PK `id`, cascading `order_id` FK, nullable `product_id` with ON DELETE SET NULL, saved `name`, positive `quantity`, nonnegative `unit_price` (10,2) |
| `sessions` | Identity PK `id`, cascading `user_id` FK, unique `token_hash`, `created_at`, `expires_at` |

## Create an administrator

Set `ADMIN_NAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` in your local environment or private `.env`, then run `npm.cmd run admin:create`. Use a new email address and your own password. The script rejects an email already assigned to an account. Remove the administrator setup variables from `.env` after creating the account. Register customer accounts from Flutter or Postman.

## Run and verify

```powershell
npm.cmd run dev
```

For a compiled local run, use `npm.cmd run build` followed by `npm.cmd start`.

| Check | Expected result |
| --- | --- |
| `GET http://localhost:3000/` | API name |
| `GET http://localhost:3000/api/test` | `{"status":"ok"}` |
| `GET http://localhost:3000/api/db-test` | `{"status":"connected"}` or a generic `503` JSON error |

Import [the Postman collection](postman/Hyper-Shop.postman_collection.json) and set `serverUrl` and your customer and admin credentials. Register a new customer, then use the separate customer and admin login requests to populate bearer tokens. Creating a product and checking out populate `productId` and `orderId`. The collection's requests change data, so point it at your development environment and follow the flow you want to exercise.

`npm.cmd test` runs the HTTP tests. To also run the PostgreSQL integration cases, create a dedicated local PostgreSQL database named `ecommerce_test` with SSL enabled. Set `TEST_DATABASE_URL` to `postgresql://<user>:<password>@127.0.0.1:<port>/ecommerce_test` (percent-encode special characters) and set `TEST_DB_SSL_CA_PATH` or `TEST_DB_SSL_CA_BASE64`. Run `npm.cmd test` again. The suite creates a unique schema, uses [test/schema.sql](test/schema.sql) to populate it, and drops only that schema after the run.

For a live Flutter service smoke test, independently load `test/schema.sql` into the public schema of an empty local `ecommerce_test` database. Point the backend's `DB_*` variables to this test database, create a test admin, and start the backend. In the Flutter terminal, set `FLUTTER_TEST_API_URL` to the local `/api` URL and set `FLUTTER_TEST_ADMIN_EMAIL` and `FLUTTER_TEST_ADMIN_PASSWORD` to the test admin credentials. Run `flutter test test/api_live_test.dart`. This creates a customer and exercises the Flutter services over HTTP against the isolated backend.

## Connect Flutter

From the Flutter directory, run `flutter pub get` and pick the command for your device.

```powershell
flutter run -d chrome --dart-define=API_BASE_URL=http://localhost:3000/api
flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000/api
flutter run --dart-define=API_BASE_URL=http://192.168.1.10:3000/api
```

The second command targets the Android Emulator. The third is for an Android phone in a debug build. Replace the example LAN IP with your computer's reachable IP address, use the same network, and allow the API port through the computer's firewall. A deployed HTTPS API URL works for physical devices, including iOS. The Flutter repository's `BACKEND_INTEGRATION.md` contains the full endpoint checklist and JSON types.

## Authentication, inventory and orders

Login returns a random bearer token and the user. The database stores the token's SHA-256 hash with an expiration time. Logout revokes that session. Passwords are hashed with bcrypt. The login route applies a per-IP limit of 10 failed attempts per 15 minutes, scoped to each running application instance.

Each customer has an independent cart. Cart totals use current product prices. Stock stays available to all customers until checkout commits. Checkout accepts `{"paymentMethod":"Cash on Delivery"}` and reads the delivery address, cart, inventory and prices from PostgreSQL. A transaction takes row locks, saves the order and historical details, deducts inventory and clears the cart before returning success.

Customers can cancel their own Pending orders. Administrators can move Pending orders to Processing, complete Processing orders, and cancel Pending or Processing orders. Cancellation restores stock for still-existing products once. Identical admin status updates return the current order. Order history retains the saved product name, price and delivery address.

## Deploy later on Vercel

Import the backend as a Vercel Express project and select Node.js 24.x. The framework detects the default export from `src/app.ts`. The local listener is in `src/server.ts`. Configure the `DB_*` credentials, `DB_SSL_CA_BASE64`, `SESSION_TTL_HOURS` and the permitted `CORS_ORIGINS` in the Vercel environment. Generate the cloud variable from the CA file.

```powershell
$aivenCaBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\ca.pem)))
```

Set `DB_SSL_CA_BASE64` to the value of `$aivenCaBase64`. PostgreSQL stores sessions and the deployment attaches a small PostgreSQL pool to Vercel Fluid compute. After deployment, use the deployed HTTPS URL with the `/api` suffix in Flutter. [Vercel Express guide](https://vercel.com/docs/frameworks/backend/express) · [Vercel pool management](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)

## Structure

```text
src/
  app.ts                       Express app and health checks
  server.ts                    Local HTTP listener
  config/db.ts                 PostgreSQL TLS pool and transaction helper
  middleware/                  Sessions, role checks and JSON errors
  routes/                      Auth, products, cart, profile and orders
  scripts/                     Administrator setup and read-only schema inspection
  utils/                       Account writes, cart locking, validation and money
test/                          HTTP tests and disposable PostgreSQL schema
postman/                       Postman collection
.env.example                   Environment variable template
.gitignore
package.json
package-lock.json
tsconfig.json
vercel.json
README.md
```
