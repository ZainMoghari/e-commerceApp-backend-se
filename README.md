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
| `products` | Identity PK `id`, `title`, `subtitle`, default `price` (10,2), aggregate `stock`, `image`, `category_id`, `created_at` |
| `product_variants` | Product FK, optional name and SKU, price, stock, default and active flags |
| `variant_images` | Variant FK, image URL, gallery position |
| `product_reviews` | Product and user FKs, one rating from 1 to 5 per verified buyer per product |
| `cart_items` | Composite key `user_id, variant_id`, product FK, positive `quantity`, selected attributes |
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
| `GET http://localhost:3000/health` | Database and schema health |
| `GET http://localhost:3000/api/test` | `{"status":"ok"}` |
| `GET http://localhost:3000/api/db-test` | `{"status":"connected"}` or a generic `503` JSON error |

Import [the Postman collection](postman/Hyper-Shop.postman_collection.json) and set `serverUrl` and your customer and admin credentials. Register a new customer, then use the separate customer and admin login requests to populate bearer tokens. Creating a product and checking out populate `productId` and `orderId`. The collection's requests change data, so point it at your development environment and follow the flow you want to exercise.

`npm.cmd test` runs the HTTP and service tests. To include the PostgreSQL integration cases, create a dedicated local PostgreSQL database named `ecommerce_test` and set `TEST_DATABASE_URL` to `postgresql://<user>:<password>@127.0.0.1:<port>/ecommerce_test`. Percent-encode special characters in the URL. The suite loads [test/schema.sql](test/schema.sql) and the catalog migration into a unique schema, then drops that schema after the run. External image providers are stubbed in the integration tests.

## PostgreSQL migrations

Before deploying the updated backend, point the `DB_*` variables at the target store database and run `npm.cmd run db:migrate:catalog` from this directory. [001_catalog.sql](migrations/001_catalog.sql) runs in a transaction. It adds variant names and galleries, verified image records, product ratings, and catalog indexes. It creates an unnamed default variant with the same price and stock for any older product that has no variants. Existing product, variant, cart, and order IDs are retained.

[002_store_operations.sql](migrations/002_store_operations.sql) adds store settings, invoice and image snapshots, delivery assignments and tracking, the delivery role, and review text. Apply it independently with `npm.cmd run db:migrate:catalog -- 002_store_operations.sql` on a database that already has migration 001. The migration seeds the store profile and PKR 200 fee and leaves the phone and hours unset. Legacy order snapshots retain their original total. The migration uses a short lock timeout and rolls back on failure.

On a database already running store operations, run `npm.cmd run db:migrate:catalog -- 003_checkout_delivery.sql` before deploying checkout changes. [003_checkout_delivery.sql](migrations/003_checkout_delivery.sql) restores legacy pending card reservations, retains internal IDs and tracker references, and numbers confirmed orders per customer. The migration adds payment attempts, configurable tax rates, and invoice protection.

## Catalog API

All paths are relative to `/api` and require a bearer token.

| Method and path | Contract |
| --- | --- |
| `GET /products` | Optional `search` and `categoryId` filters combine. Returns `categoryId`, nullable `rating`, `reviewCount`, and `soldToday` with existing product fields. |
| `GET /products/:id` | Returns main images, named variants and their ordered galleries, plus `rating`, `reviewCount`, `myRating`, and `canReview`. |
| `PUT /products/:id/review` | Customers with a completed purchase can create or replace a rating with `{"rating": 4}`. Returns the saved rating. |
| `POST /admin/products/verify-image` | Accepts `imageBase64`, `mimeType`, `title`, `description`, and optional `variantName`. Supports JPEG, PNG, and WebP up to 3 MB before encoding. A match includes a Cloudinary `url`. Mismatch and uncertain results include the decision and explanation. |
| `POST /admin/products` | Accepts an ordered product gallery of up to 20 verified URLs and up to 8 verified URLs per named variant. The first image is the cover. |
| `PATCH /admin/products/:id` | Accepts existing option edits by ID and appends new options when the ID is omitted. New options require name, unique SKU, price, stock and verified images. Existing non-default options may be deactivated. A stale `expectedStock` returns `409 STOCK_CHANGED`. |
| `GET /cart` and cart mutations | Existing `variantId` selection flows include the selected option name and cover image. Checkout records the chosen variant ID and option name in the order snapshot. |

The backend sends the product and option context to Gemini and requires all applicable checks to pass with a confidence score of at least 85. An approved upload goes directly from the server to Cloudinary. Product writes validate the returned URL against the recorded verification context. Identical bytes in the same context reuse a stored approval. Gemini's decision is a catalog consistency check. It cannot establish authenticity. The previous Cloudinary upload-signature route has been retired.

Ratings are the average of verified buyers' individual integer ratings, rounded to one decimal place. Products without ratings return `rating: null` and `reviewCount: 0`. `soldToday` sums line-item quantities for orders placed during the current `Asia/Karachi` calendar day. It includes paid card orders and completed Cash on Delivery orders, and excludes cancelled, failed, and other pending orders. The catalog exposes product totals only.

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

Card checkout returns an `attemptId` and hosted `checkoutUrl`. Customers can poll `GET /orders/payment-attempts/:id` or close their checkout with `POST /orders/payment-attempts/:id/cancel`. A signed Safepay capture or server-side Tracker verification creates the numbered order and deducts stock in one transaction. Retrying a live checkout with the same cart and delivery details reuses its tracker. Once Safepay's hosted authorization expires, the backend checks the old tracker before opening a replacement.

Customers can cancel their own Pending or Processing orders. A cancellation restores stock once. The backend requests eligible card refunds through Safepay and records an unconfirmed provider result for admin review. Admins can check refunds from unfulfilled attempts and reconcile a provider result using the Payment refunds screen. Late captures after cancellation or when inventory is unavailable enter the same refund workflow.

The order invoice contains subtotal, delivery fee, tax in basis points, tax amount, and total. The backend computes these using integer paisa, rounds tax once on the merchandise subtotal, and passes the saved card total to Safepay. The cart exposes its subtotal, current delivery fee and both rates. Cart checkout can send its expected total for stale quote detection. Existing order totals and payment references remain usable after migration.

## Store and delivery API

| Method and path | Contract |
| --- | --- |
| `GET /store-settings` | Public store name, delivery name, address, optional phone and hours, delivery fee, and card/COD tax in basis points. |
| `PUT /admin/store-settings` | Admin validates and updates the store profile and future order delivery fee and tax rates. |
| `GET /cart/recommendations` | Customer recommendations favor in-stock products in cart categories and exclude products already in the cart. |
| `GET /admin/delivery-staff`, `POST /admin/delivery-staff`, `PATCH /admin/delivery-staff/:id` | List, create, and manage delivery-only accounts. Deactivation revokes their sessions. |
| `PUT /admin/orders/:id/delivery` | Assign active staff or clear an assignment before shipment. |
| `GET /delivery/orders`, `PATCH /delivery/orders/:id/status` | Delivery staff read their assignments and move them from Ready for Delivery to Picked Up, Out for Delivery, then Completed. |

Configure the real store phone and working hours in Store Settings. Create delivery accounts for actual staff and assign an order before handing it off. No additional deployment secrets are required for these features.

## Deploy on Vercel

The Vercel Express project detects the default export from `src/app.ts`. The local listener is in `src/server.ts`. Check the production variables with `vercel env ls production` before pushing the linked production branch. The catalog requires `DB_*`, `DB_SSL_CA_BASE64` (or a deployed CA file), `GEMINI_API_KEY`, and the three `CLOUDINARY_*` credentials. Preserve the existing Safepay, session and CORS configuration. Apply the catalog migration before the Git push. Generate the CA variable from the PEM file.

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
