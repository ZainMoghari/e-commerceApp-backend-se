import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from 'pg';
import { closeDatabase, database } from '../src/config/db';
import { tokenHash } from '../src/middleware/auth.middleware';
import { createAccount, type User } from '../src/utils/accounts';
import { startHttp } from './http';

interface Product {
  id: number;
  title: string;
  subtitle: string;
  price: string;
  image: string | null;
  stock: number;
}

interface Order {
  id: number;
  email: string;
  items: Array<{ name: string; quantity: number }>;
  total: string;
  status: string;
  canCancel: boolean;
}

const testUrl = process.env.TEST_DATABASE_URL;
const credentials = {
  name: 'Customer', email: 'customer@example.test', password: 'a test passphrase',
  address: 'Original address',
};
const secondEmail = 'second@example.test';
const checkoutBody = { paymentMethod: 'Cash on Delivery' };
const emptyCart = { items: [], totalItems: 0, total: 0 };

test('Express against an isolated PostgreSQL schema', {
  skip: !testUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL integration suite.',
}, async (t) => {
  const url = new URL(testUrl!);
  const { TEST_DB_SSL_CA_PATH: caPath, TEST_DB_SSL_CA_BASE64: caBase64 } = process.env;
  assert.equal(url.protocol, 'postgresql:');
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.equal(url.pathname, '/ecommerce_test');
  assert(url.username && url.password && url.port && !url.search && !url.hash);
  assert(caBase64 || caPath, 'Set TEST_DB_SSL_CA_PATH or TEST_DB_SSL_CA_BASE64.');

  const schema = 'ecommerce_test_' + randomUUID().replaceAll('-', '');
  const connection = {
    host: url.hostname, port: Number(url.port), database: 'ecommerce_test',
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl: {
      rejectUnauthorized: true,
      ca: caBase64 ? Buffer.from(caBase64, 'base64') : readFileSync(caPath!),
    },
  };
  const setup = new Client({ ...connection, connectionTimeoutMillis: 4000 });
  let schemaCreated = false;
  let closeHttp: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeHttp?.();
      await closeDatabase();
      if (schemaCreated) await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await setup.end();
    }
  });
  await setup.connect();
  await setup.query('CREATE SCHEMA ' + schema);
  schemaCreated = true;
  Object.assign(process.env, {
    NODE_ENV: 'test', TEST_DB_SCHEMA: schema, DB_HOST: connection.host, DB_PORT: url.port,
    DB_NAME: connection.database, DB_USER: connection.user, DB_PASSWORD: connection.password,
    DB_SSL_CA_PATH: caPath ?? '', DB_SSL_CA_BASE64: caBase64 ?? '', SESSION_TTL_HOURS: '24',
  });
  const db = database();
  await db.query(readFileSync('test/schema.sql', 'utf8'));
  const { default: app } = await import('../src/app.js');
  const { close, request } = await startHttp(app);
  closeHttp = close;
  const api = '/api';
  const login = (email: string) => request<{ token: string; user: User }>('POST', api + '/auth/login', {
    body: { email, password: credentials.password },
  });
  let customer: User;
  let buyer: string;
  let secondBuyer: string;
  let admin: string;
  let product: Product;
  let secondProduct: Product;
  let order: Order;

  await t.test('database health, registration, normalized duplicates, and opaque sessions', async () => {
    assert.deepEqual((await request('GET', api + '/db-test')).body, { status: 'connected' });
    assert.equal((await db.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0].ssl, true);
    const registration = await request<User>('POST', api + '/auth/register', { body: {
      ...credentials, email: '  CUSTOMER@Example.Test ', role: 'admin',
    } });
    assert.equal(registration.status, 201);
    customer = registration.body;
    assert.deepEqual(customer, {
      id: customer.id, name: 'Customer', email: credentials.email, role: 'customer', address: credentials.address,
    });
    const stored = (await db.query('SELECT password_hash FROM users WHERE id = $1', [customer.id])).rows[0];
    assert.match(stored.password_hash, /^\$2b\$12\$/);
    const duplicate = await request('POST', api + '/auth/register', { body: credentials });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(duplicate.body, { message: 'An account with that email already exists.', code: 'EMAIL_EXISTS' });
    const concurrent = await Promise.all([
      request('POST', api + '/auth/register', { body: { ...credentials, email: secondEmail } }),
      request('POST', api + '/auth/register', { body: { ...credentials, email: secondEmail.toUpperCase() } }),
    ]);
    assert.deepEqual(concurrent.map((res) => res.status).sort(), [201, 409]);
    const wrong = await request('POST', api + '/auth/login', {
      body: { email: credentials.email, password: 'wrong passphrase' },
    });
    assert.equal(wrong.status, 401);
    const correct = await login('CUSTOMER@example.test');
    assert.equal(correct.status, 200);
    assert.match(correct.body.token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(correct.body, { token: correct.body.token, user: customer });
    buyer = correct.body.token;
    const session = (await db.query(
      'SELECT token_hash, expires_at > now() AS active FROM sessions WHERE user_id = $1', [customer.id],
    )).rows[0];
    assert.deepEqual(session, { token_hash: tokenHash(buyer), active: true });
    assert.equal((await request('GET', api + '/me', { token: randomBytes(32).toString('base64url') })).status, 401);
    const expiring = (await login(credentials.email)).body.token;
    await db.query('UPDATE sessions SET expires_at = now() WHERE token_hash = $1', [tokenHash(expiring)]);
    assert.equal((await request('GET', api + '/me', { token: expiring })).status, 401);
    secondBuyer = (await login(secondEmail)).body.token;
    await createAccount('Administrator', 'admin@example.test', credentials.password, null, 'admin');
    const adminLogin = await login('admin@example.test');
    assert.equal(adminLogin.body.user.role, 'admin');
    admin = adminLogin.body.token;
  });

  await t.test('role gates, product CRUD, exact shapes and literal case-insensitive search', async () => {
    const inputs = { title: 'Headphones', subtitle: '20% Better Audio', price: '0.10', image: 'images/headphone.png', stock: 5 };
    assert.equal((await request('POST', api + '/admin/products', { token: buyer, body: inputs })).status, 403);
    assert.equal((await request('PATCH', api + '/admin/products/1', { token: buyer, body: inputs })).status, 403);
    assert.equal((await request('DELETE', api + '/admin/products/1', { token: buyer })).status, 403);
    assert.equal((await request('GET', api + '/admin/orders', { token: buyer })).status, 403);
    assert.equal((await request('GET', api + '/cart', { token: admin })).status, 403);
    assert.equal((await request('GET', api + '/products')).status, 401);
    const created = await request<Product>('POST', api + '/admin/products', { token: admin, body: inputs });
    assert.equal(created.status, 201);
    product = created.body;
    assert.deepEqual(product, { id: product.id, ...inputs });
    const second = await request<Product>('POST', api + '/admin/products', {
      token: admin, body: { title: 'Mouse', subtitle: 'Wireless', price: 0.2 },
    });
    assert.equal(second.status, 201);
    assert.deepEqual(second.body, {
      id: second.body.id, title: 'Mouse', subtitle: 'Wireless', price: '0.20', stock: 0, image: null,
    });
    const patch = await request<Product>('PATCH', api + '/admin/products/' + product.id, {
      token: admin, body: { subtitle: '20% Better Audio!' },
    });
    assert.equal(patch.status, 200);
    product = { ...product, subtitle: '20% Better Audio!' };
    assert.deepEqual(patch.body, product);
    secondProduct = (await request<Product>('PATCH', api + '/admin/products/' + second.body.id, {
      token: admin, body: { stock: 2, image: 'https://example.test/mouse.png' },
    })).body;
    assert.equal(secondProduct.stock, 2);
    assert.equal(secondProduct.image, 'https://example.test/mouse.png');
    assert.deepEqual((await request('GET', api + '/products', { token: buyer })).body, [product, secondProduct]);
    for (const search of ['HEADPHONES', '20% bEtTeR', '%']) {
      assert.deepEqual((await request('GET', api + '/products?search=' + encodeURIComponent(search), {
        token: buyer,
      })).body, [product]);
    }
    assert.deepEqual((await request('GET', api + '/products?search=missing', { token: admin })).body, []);
    assert.equal((await request('GET', api + '/products?search=a&search=b', { token: buyer })).status, 400);
    assert.equal((await request('POST', api + '/admin/products', { token: admin, body: {
      ...inputs, price: '1.451',
    } })).status, 422);
  });

  const add = (token: string, productId: number | string, quantity: number) => request(
    'POST', api + '/cart/items', { token, body: { productId, quantity, userId: -100, total: 999 } },
  );
  const buy = (token: string) => request<Order>('POST', api + '/orders', {
    token, body: { ...checkoutBody, total: 0, deliveryAddress: 'Untrusted input' },
  });
  const list = (token: string) => request<Order[]>('GET', api + '/orders', { token });
  const cancel = (token: string, orderId: number) =>
    request<Order>('POST', api + '/orders/' + orderId + '/cancel', { token });
  const setStatus = (orderId: number, status: string) =>
    request<Order>('PATCH', api + '/admin/orders/' + orderId + '/status', { token: admin, body: { status } });
  const stock = async (id: number) => (await db.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0]?.stock;

  await t.test('cart quantity, current prices, ownership, validation, removal and clearing', async () => {
    assert.deepEqual((await request('GET', api + '/cart', { token: buyer })).body, emptyCart);
    assert.equal((await add(buyer, '1.5', 1)).status, 400);
    assert.equal((await add(buyer, product.id, 0)).status, 422);
    assert.equal((await add(buyer, 2147483647, 1)).status, 404);
    assert.equal((await add(buyer, product.id.toString(), 1)).status, 200);
    assert.deepEqual((await add(buyer, product.id, 2)).body, {
      items: [{ product, quantity: 3 }], totalItems: 3, total: '0.30',
    });
    const tooMany = await add(buyer, product.id, 3);
    assert.equal(tooMany.status, 409);
    assert.equal((tooMany.body as { code: string }).code, 'OUT_OF_STOCK');
    const set = await request('PUT', api + '/cart/items/' + product.id, { token: buyer, body: { quantity: 2 } });
    assert.deepEqual(set.body, { items: [{ product, quantity: 2 }], totalItems: 2, total: '0.20' });
    assert.equal(await stock(product.id), 5);
    assert.deepEqual((await request('GET', api + '/cart', { token: secondBuyer })).body, emptyCart);
    assert.equal((await request('DELETE', api + '/cart/items/' + product.id, { token: secondBuyer })).status, 404);
    await add(secondBuyer, product.id, 1);
    assert.deepEqual((await request('DELETE', api + '/cart/items/' + product.id, { token: secondBuyer })).body, emptyCart);
    await add(secondBuyer, product.id, 1);
    assert.deepEqual((await request('DELETE', api + '/cart', { token: secondBuyer })).body, emptyCart);
    assert.equal((await add(buyer, secondProduct.id, 1)).status, 200);
  });

  await t.test('profile, checkout validation and late failure roll back all writes', async () => {
    assert.deepEqual((await request('GET', api + '/me', { token: buyer })).body, customer);
    const badAddress = await request('PUT', api + '/me/address', { token: buyer, body: { address: '  ' } });
    assert.equal(badAddress.status, 422);
    const updated = await request('PUT', api + '/me/address', {
      token: buyer, body: { address: '  Delivery Street  ', userId: -100 },
    });
    assert.deepEqual(updated.body, { ...customer, address: 'Delivery Street' });
    assert.equal((await buy(secondBuyer)).status, 409);
    assert.equal((await request('POST', api + '/orders', { token: buyer, body: { paymentMethod: 'Other' } })).status, 422);
    await db.query('UPDATE users SET address = NULL WHERE id = $1', [customer.id]);
    assert.equal((await buy(buyer)).status, 422);
    await request('PUT', api + '/me/address', { token: buyer, body: { address: 'Delivery Street' } });
    await db.query('UPDATE products SET stock = 1 WHERE id = $1', [product.id]);
    assert.equal((await buy(buyer)).status, 409);
    await db.query('UPDATE products SET stock = 5 WHERE id = $1', [product.id]);

    await db.query(`CREATE FUNCTION fail_cart_clear() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test rollback'; END $$;
      CREATE TRIGGER fail_cart_clear BEFORE DELETE ON cart_items
      FOR EACH ROW EXECUTE FUNCTION fail_cart_clear();`);
    try {
      const failure = await buy(buyer);
      assert.equal(failure.status, 500);
      assert.deepEqual(failure.body, {
        message: 'The store could not complete the request. Please try again.', code: 'INTERNAL_ERROR',
      });
      assert.equal(await stock(product.id), 5);
      assert.equal(await stock(secondProduct.id), 2);
      assert.equal((await db.query('SELECT COUNT(*) AS count FROM order_items')).rows[0].count, '0');
      assert.deepEqual((await list(buyer)).body, []);
      assert.deepEqual((await request('GET', api + '/cart', { token: buyer })).body, {
        items: [{ product, quantity: 2 }, { product: secondProduct, quantity: 1 }],
        totalItems: 3, total: '0.40',
      });
    } finally {
      await db.query('DROP TRIGGER fail_cart_clear ON cart_items');
    }
  });

  await t.test('concurrent checkout creates one exact order and preserves snapshots', async () => {
    const results = await Promise.all([buy(buyer), buy(buyer)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    order = results.find((result) => result.status === 201)!.body;
    assert.deepEqual(order, {
      id: order.id, email: credentials.email, total: '0.40', status: 'Pending', canCancel: true,
      items: [{ name: product.title, quantity: 2 }, { name: secondProduct.title, quantity: 1 }],
    });
    assert.equal(await stock(product.id), 3);
    assert.equal(await stock(secondProduct.id), 1);
    assert.deepEqual((await request('GET', api + '/cart', { token: buyer })).body, emptyCart);
    assert.deepEqual((await list(buyer)).body, [order]);
    assert.deepEqual((await list(secondBuyer)).body, []);
    assert.equal((await cancel(secondBuyer, order.id)).status, 404);
    await request('PUT', api + '/me/address', { token: buyer, body: { address: 'New address' } });
    await request('PATCH', api + '/admin/products/' + product.id, {
      token: admin, body: { title: 'New title', price: 55 },
    });
    assert.deepEqual((await list(buyer)).body, [order]);
    assert.deepEqual((await db.query(
      `SELECT o.delivery_address, o.payment_method, i.name, i.unit_price
       FROM orders o JOIN order_items i ON i.order_id = o.id
       WHERE o.id = $1 AND i.product_id = $2`, [order.id, product.id],
    )).rows[0], {
      delivery_address: 'Delivery Street', payment_method: 'Cash on Delivery',
      name: 'Headphones', unit_price: '0.10',
    });
  });

  await t.test('concurrent customer cancellation restores stock once and deleted products preserve history', async () => {
    const deletion = await request('DELETE', api + '/admin/products/' + secondProduct.id, { token: admin });
    assert.equal(deletion.status, 204);
    assert.equal(deletion.body, null);
    assert.equal(await stock(secondProduct.id), undefined);
    assert.equal((await request('DELETE', api + '/admin/products/' + secondProduct.id, { token: admin })).status, 404);
    const results = await Promise.all([cancel(buyer, order.id), cancel(buyer, order.id)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.deepEqual((await list(buyer)).body, [{ ...order, status: 'Cancelled', canCancel: false }]);
    assert.equal(await stock(product.id), 5);
    assert.deepEqual((await db.query(
      'SELECT product_id, name, unit_price FROM order_items WHERE order_id = $1 ORDER BY id',
      [order.id],
    )).rows[1], { product_id: null, name: secondProduct.title, unit_price: '0.20' });
    assert.equal((await setStatus(order.id, 'Cancelled')).status, 200);
    assert.equal(await stock(product.id), 5);
    assert.equal((await setStatus(order.id, 'Pending')).status, 409);
  });

  await t.test('competing customers, admin transitions, idempotent admin cancellation and logout', async () => {
    await request('PATCH', api + '/admin/products/' + product.id, { token: admin, body: { stock: 1 } });
    await Promise.all([add(buyer, product.id, 1), add(secondBuyer, product.id, 1)]);
    const competing = await Promise.all([buy(buyer), buy(secondBuyer)]);
    assert.deepEqual(competing.map((result) => result.status).sort(), [201, 409]);
    assert.equal(await stock(product.id), 0);
    const winner = competing.find((result) => result.status === 201)!.body;
    const owner = winner.email === credentials.email ? buyer : secondBuyer;
    const adminOrders = await request<Order[]>('GET', api + '/admin/orders', { token: admin });
    assert.deepEqual(adminOrders.body.map((row) => row.id), [winner.id, order.id]);
    assert(adminOrders.body.every((row) => row.canCancel === false));
    assert.equal((await setStatus(winner.id, 'completed')).status, 422);
    assert.equal((await setStatus(winner.id, 'Completed')).status, 409);
    assert.deepEqual((await setStatus(winner.id, 'Processing')).body,
      { ...winner, status: 'Processing', canCancel: false });
    assert.equal((await cancel(owner, winner.id)).status, 409);
    const adminCancels = await Promise.all([setStatus(winner.id, 'Cancelled'), setStatus(winner.id, 'Cancelled')]);
    assert.deepEqual(adminCancels.map((result) => result.status), [200, 200]);
    assert.equal(await stock(product.id), 1);
    await request('DELETE', api + '/cart', { token: buyer });
    await add(buyer, product.id, 1);
    const finalOrder = (await buy(buyer)).body;
    assert.equal((await setStatus(finalOrder.id, 'Processing')).status, 200);
    assert.equal((await setStatus(finalOrder.id, 'Completed')).body.status, 'Completed');
    assert.equal((await setStatus(finalOrder.id, 'Cancelled')).status, 409);
    assert.equal((await cancel(buyer, finalOrder.id)).status, 409);
    const logout = await request('POST', api + '/auth/logout', { token: buyer });
    assert.equal(logout.status, 204);
    assert.equal(logout.body, null);
    assert.equal((await request('GET', api + '/me', { token: buyer })).status, 401);
    assert.equal((await db.query('SELECT 1 FROM sessions WHERE token_hash = $1', [tokenHash(buyer)])).rowCount, 0);
  });

  await t.test('repeated failed login requests are throttled', async () => {
    let response;
    for (let i = 0; i < 11; i++) {
      response = await request('POST', api + '/auth/login', {
        body: { email: 'unknown@example.test', password: 'wrong-passphrase' },
      });
      assert([401, 429].includes(response.status));
    }
    assert.equal(response?.status, 429);
    assert.equal((response?.body as { code: string }).code, 'RATE_LIMITED');
    assert(response?.headers.has('retry-after'));
  });
});

