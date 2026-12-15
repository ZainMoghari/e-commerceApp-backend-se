
import assert from 'node:assert/strict';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from 'pg';
import { v2 as cloudinary } from 'cloudinary';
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

interface CartItem {
  product: Product;
  variantId: string;
  variantAttributes: Record<string, string>;
  selectedAttributes: Record<string, string>;
  quantity: number;
}

interface Cart {
  items: CartItem[];
  totalItems: number;
  total: string | number;
  deliveryFee: string;
  taxRates: Record<string, number>;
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
  name: 'Customer',
  email: 'customer@example.test',
  password: 'a test passphrase',
  address: 'Original address',
};

const secondEmail = 'second@example.test';
const checkoutBody = { paymentMethod: 'Cash on Delivery' };
const emptyCart: Cart = {
  items: [],
  totalItems: 0,
  total: '0.00',
  deliveryFee: '200.00',
  taxRates: {'Cash on Delivery': 1500, 'Credit Card': 500},
};

test(
  'Express against an isolated PostgreSQL schema',
  {
    skip: !testUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL integration suite.',
  },
  async (t) => {
      const url = new URL(testUrl!);

    assert.equal(url.protocol, 'postgresql:');
    assert(['127.0.0.1', 'localhost'].includes(url.hostname));
    assert.equal(url.pathname, '/ecommerce_test');
    assert(
      url.username &&
      url.password &&
      url.port &&
      !url.search &&
      !url.hash,
    );

    const schema = 'ecommerce_test_' + randomUUID().replaceAll('-', '');

    const connection = {
      host: url.hostname,
      port: Number(url.port),
      database: 'ecommerce_test',
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      ssl: false,
    };

    const setup = new Client({
      ...connection,
      connectionTimeoutMillis: 4000,
    });

    let schemaCreated = false;
    let closeHttp: (() => Promise<void>) | undefined;

    t.after(async () => {
  try {
    await closeHttp?.();
    await closeDatabase();

    if (schemaCreated) {
      await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
    }
  } finally {
    await setup.end();

    if (previousSafepayEnv.apiKey === undefined) {
      delete process.env.SAFEPAY_API_KEY;
    } else {
      process.env.SAFEPAY_API_KEY = previousSafepayEnv.apiKey;
    }

    if (previousSafepayEnv.webhookSecret === undefined) {
      delete process.env.SAFEPAY_WEBHOOK_SECRET;
    } else {
      process.env.SAFEPAY_WEBHOOK_SECRET = previousSafepayEnv.webhookSecret;
    }
  }
});

    await setup.connect();
    await setup.query('CREATE SCHEMA ' + schema);
    schemaCreated = true;

        Object.assign(process.env, {
      NODE_ENV: 'test',
      TEST_DB_SCHEMA: schema,
      DB_HOST: connection.host,
      DB_PORT: url.port,
      DB_NAME: connection.database,
      DB_USER: connection.user,
      DB_PASSWORD: connection.password,
      DB_SSL_CA_PATH: '',
      DB_SSL_CA_BASE64: '',
      SESSION_TTL_HOURS: '24',
    });

    const db = database();
    const approval = (url: string, title: string, description: string, name: string | null = null) =>
      db.query(
        'INSERT INTO catalog_image_verifications (content_hash, context_hash, image_url) VALUES ($1, $2, $3)',
        [
          createHash('sha256').update(url).digest('hex'),
          createHash('sha256').update(JSON.stringify([
            title.toLowerCase(), description.toLowerCase(), name?.toLowerCase() ?? null,
          ])).digest('hex'),
          url,
        ],
      );
    const previousSafepayEnv = {
  apiKey: process.env.SAFEPAY_API_KEY,
  webhookSecret: process.env.SAFEPAY_WEBHOOK_SECRET,
};

process.env.SAFEPAY_API_KEY = 'test-safepay-api-key';
process.env.SAFEPAY_WEBHOOK_SECRET = 'test-safepay-webhook-secret';

    await db.query(readFileSync('test/schema.sql', 'utf8'));
    await db.query(readFileSync('migrations/001_catalog.sql', 'utf8'));
    await db.query(readFileSync('migrations/002_store_operations.sql', 'utf8'));

    const { default: app } = await import('../src/app.js');
    const { close, request } = await startHttp(app);

    closeHttp = close;

    const api = '/api';
    const webhookSecret = process.env.SAFEPAY_WEBHOOK_SECRET!;

const sendSafepayWebhook = (
  payload: object,
  signatureOverride?: string,
) => {
  const raw = JSON.stringify(payload);

  const signature =
    signatureOverride ??
    createHmac('sha512', webhookSecret)
      .update(raw)
      .digest('hex');

  return request(
    'POST',
    '/api/webhooks/safepay',
    {
      raw,
      headers: {
        'X-SFPY-SIGNATURE': signature,
      },
    },
  );
};

    const login = (email: string) =>
      request<{ token: string; user: User }>(
        'POST',
        api + '/auth/login',
        {
          body: {
            email,
            password: credentials.password,
          },
        },
      );

    let customer: User;
    let buyer: string;
    let secondBuyer: string;
    let admin: string;

    let product: Product;
    let secondProduct: Product;
    let configurableProduct: Product;

    let blackVariantId: number;
    let whiteVariantId: number;

    let order: Order;

    const defaultVariantId = async (
  productId: number,
): Promise<number> => {
  const result = await db.query<{ id: string | number }>(
    `SELECT id
     FROM product_variants
     WHERE product_id = $1 AND is_default = true`,
    [productId],
  );

  if (!result.rows[0]) {
    throw new Error(`Default variant not found for product ${productId}`);
  }

  return Number(result.rows[0].id);
};

    const stock = async (
      productId: number,
    ): Promise<number | undefined> => {
      const result = await db.query(
        `SELECT stock
         FROM product_variants
         WHERE product_id = $1 AND is_default = true`,
        [productId],
      );

      return result.rowCount
        ? Number(result.rows[0].stock)
        : undefined;
    };

    const setStock = async (
      productId: number,
      quantity: number,
    ) => {
      await db.query(
        `UPDATE product_variants
         SET stock = $2
         WHERE product_id = $1 AND is_default = true`,
        [productId, quantity],
      );

      await db.query(
        'UPDATE products SET stock = $2 WHERE id = $1',
        [productId, quantity],
      );
    };

    const cartItem = async (
      item: Product,
      quantity: number,
    ): Promise<CartItem> => ({
      product: item,
      variantId: String(await defaultVariantId(item.id)),
      variantAttributes: {},
      selectedAttributes: {},
      quantity,
    });

    const expectedCart = async (
      items: Array<{ product: Product; quantity: number }>,
    ): Promise<Cart> => ({
      ...emptyCart,
      items: await Promise.all(
        items.map(({ product: item, quantity }) =>
          cartItem(item, quantity),
        ),
      ),
      totalItems: items.reduce(
        (sum, item) => sum + item.quantity,
        0,
      ),
      total: items
        .reduce(
          (sum, item) =>
            sum + Number(item.product.price) * item.quantity,
          0,
        )
        .toFixed(2),
    });

    await t.test(
      'database health, registration, normalized duplicates, and opaque sessions',
      async () => {
        assert.deepEqual(
          (await request('GET', api + '/db-test')).body,
          {
            status: 'connected',
          },
        );


        const registration = await request<User>(
          'POST',
          api + '/auth/register',
          {
            body: {
              ...credentials,
              email: '  CUSTOMER@Example.Test ',
              role: 'admin',
            },
          },
        );

        assert.equal(registration.status, 201);

        customer = registration.body;

        assert.deepEqual(customer, {
          id: customer.id,
          name: 'Customer',
          email: credentials.email,
          role: 'customer',
          address: credentials.address,
        });

        const stored = (
          await db.query(
            'SELECT password_hash FROM users WHERE id = $1',
            [customer.id],
          )
        ).rows[0];

        assert.match(stored.password_hash, /^\$2b\$12\$/);

        const duplicate = await request(
          'POST',
          api + '/auth/register',
          {
            body: credentials,
          },
        );

        assert.equal(duplicate.status, 409);

        assert.deepEqual(duplicate.body, {
          message: 'An account with that email already exists.',
          code: 'EMAIL_EXISTS',
        });

        const concurrent = await Promise.all([
          request('POST', api + '/auth/register', {
            body: {
              ...credentials,
              email: secondEmail,
            },
          }),
          request('POST', api + '/auth/register', {
            body: {
              ...credentials,
              email: secondEmail.toUpperCase(),
            },
          }),
        ]);

        assert.deepEqual(
          concurrent.map((res) => res.status).sort(),
          [201, 409],
        );

        const wrong = await request(
          'POST',
          api + '/auth/login',
          {
            body: {
              email: credentials.email,
              password: 'wrong passphrase',
            },
          },
        );

        assert.equal(wrong.status, 401);

        const correct = await login('CUSTOMER@example.test');

        assert.equal(correct.status, 200);
        assert.match(correct.body.token, /^[A-Za-z0-9_-]{43}$/);

        assert.deepEqual(correct.body, {
          token: correct.body.token,
          user: customer,
        });

        buyer = correct.body.token;

        const session = (
          await db.query(
            `SELECT token_hash, expires_at > now() AS active
             FROM sessions
             WHERE user_id = $1`,
            [customer.id],
          )
        ).rows[0];

        assert.deepEqual(session, {
          token_hash: tokenHash(buyer),
          active: true,
        });

        assert.equal(
          (
            await request('GET', api + '/me', {
              token: randomBytes(32).toString('base64url'),
            })
          ).status,
          401,
        );

        const expiring = (await login(credentials.email)).body.token;

        await db.query(
          'UPDATE sessions SET expires_at = now() WHERE token_hash = $1',
          [tokenHash(expiring)],
        );

        assert.equal(
          (
            await request('GET', api + '/me', {
              token: expiring,
            })
          ).status,
          401,
        );

        secondBuyer = (await login(secondEmail)).body.token;

        await createAccount(
          'Administrator',
          'admin@example.test',
          credentials.password,
          null,
          'admin',
        );

        const adminLogin = await login('admin@example.test');

        assert.equal(adminLogin.body.user.role, 'admin');

        admin = adminLogin.body.token;
      },
    );

    await t.test(
      'role gates, product CRUD, exact shapes and literal case-insensitive search',
      async () => {
        const inputs = {
          title: 'Headphones',
          subtitle: '20% Better Audio',
          price: '0.10',
          image: null,
          stock: 5,
        };

        assert.equal(
          (
            await request('POST', api + '/admin/products', {
              token: buyer,
              body: inputs,
            })
          ).status,
          403,
        );

        assert.equal(
          (
            await request('PATCH', api + '/admin/products/1', {
              token: buyer,
              body: inputs,
            })
          ).status,
          403,
        );

        assert.equal(
          (
            await request('DELETE', api + '/admin/products/1', {
              token: buyer,
            })
          ).status,
          403,
        );

        assert.equal(
          (
            await request('GET', api + '/admin/orders', {
              token: buyer,
            })
          ).status,
          403,
        );

        assert.equal(
          (
            await request('GET', api + '/cart', {
              token: admin,
            })
          ).status,
          403,
        );

        assert.equal(
          (await request('GET', api + '/products')).status,
          401,
        );

        const created = await request<Product>(
          'POST',
          api + '/admin/products',
          {
            token: admin,
            body: inputs,
          },
        );

        assert.equal(created.status, 201);

        product = created.body;

        assert.deepEqual(product, {
          id: product.id,
          ...inputs,
        });

        assert.equal(await stock(product.id), 5);

        const second = await request<Product>(
          'POST',
          api + '/admin/products',
          {
            token: admin,
            body: {
              title: 'Mouse',
              subtitle: 'Wireless',
              price: 0.2,
            },
          },
        );

        assert.equal(second.status, 201);

        assert.deepEqual(second.body, {
          id: second.body.id,
          title: 'Mouse',
          subtitle: 'Wireless',
          price: '0.20',
          stock: 0,
          image: null,
        });

        const patch = await request<Product>(
          'PATCH',
          api + '/admin/products/' + product.id,
          {
            token: admin,
            body: {
              subtitle: '20% Better Audio!',
            },
          },
        );

        assert.equal(patch.status, 200);

        product = {
          ...product,
          subtitle: '20% Better Audio!',
        };

        assert.deepEqual(patch.body, product);

        await approval('https://example.test/mouse.png', 'Mouse', 'Wireless');
        secondProduct = (
          await request<Product>(
            'PATCH',
            api + '/admin/products/' + second.body.id,
            {
              token: admin,
              body: {
                stock: 2,
                image: 'https://example.test/mouse.png',
              },
            },
          )
        ).body;

        assert.equal(secondProduct.stock, 2);
        assert.equal(
          secondProduct.image,
          'https://example.test/mouse.png',
        );

        assert.equal(await stock(secondProduct.id), 2);

        assert.deepEqual(
          (
            await request('GET', api + '/products', {
              token: buyer,
            })
          ).body,
          [product, secondProduct].map((item) => ({
            ...item, categoryId: null, rating: null, reviewCount: 0, soldToday: 0,
          })),
        );

        for (const search of [
          'HEADPHONES',
          '20% bEtTeR',
          '%',
        ]) {
          assert.deepEqual(
            (
              await request(
                'GET',
                api + '/products?search=' + encodeURIComponent(search),
                {
                  token: buyer,
                },
              )
            ).body,
            [{ ...product, categoryId: null, rating: null, reviewCount: 0, soldToday: 0 }],
          );
        }

        assert.deepEqual(
          (
            await request('GET', api + '/products?search=missing', {
              token: admin,
            })
          ).body,
          [],
        );

        assert.equal(
          (
            await request(
              'GET',
              api + '/products?search=a&search=b',
              {
                token: buyer,
              },
            )
          ).status,
          400,
        );

        assert.equal(
          (
            await request('POST', api + '/admin/products', {
              token: admin,
              body: {
                ...inputs,
                price: '1.451',
              },
            })
          ).status,
          422,
        );

        // Create a category.
        const category = await request<{
          id: number;
          name: string;
        }>(
          'POST',
          api + '/admin/categories',
          {
            token: admin,
            body: {
              name: 'IT Accessories',
            },
          },
        );

        assert.equal(category.status, 201);
        assert.equal(category.body.name, 'IT Accessories');

        // Create a configurable product with stock and non-stock attributes.
        const configurable = await request<Product>(
          'POST',
          api + '/admin/products',
          {
            token: admin,
            body: {
              title: 'Gaming Mouse',
              subtitle: 'Configurable gaming mouse',
              price: '30.00',
              categoryId: category.body.id,
              priceMode: 'perVariant',
              attributes: [
                {
                  name: 'Color',
                  inputType: 'select',
                  affectsStock: true,
                  isRequired: true,
                  options: ['Black', 'White'],
                },
                {
                  name: 'Material',
                  inputType: 'select',
                  affectsStock: false,
                  isRequired: true,
                  options: ['Plastic', 'Metal'],
                },
              ],
              variants: [
                {
                  sku: 'MOUSE-BLACK',
                  price: '30.00',
                  stock: 4,
                  isDefault: true,
                  attributes: {
                    Color: 'Black',
                  },
                },
                {
                  sku: 'MOUSE-WHITE',
                  price: '35.00',
                  stock: 6,
                  isDefault: false,
                  attributes: {
                    Color: 'White',
                  },
                },
              ],
            },
          },
        );

        assert.equal(configurable.status, 201);

        configurableProduct = configurable.body;

        assert.equal(configurableProduct.title, 'Gaming Mouse');
        assert.equal(configurableProduct.price, '30.00');
        assert.equal(configurableProduct.stock, 10);

        const details = await request<{
          categoryId: number;
          attributes: Array<{
            name: string;
            inputType: string;
            affectsStock: boolean;
            isRequired: boolean;
            options: Array<{ value: string }>;
          }>;
          variants: Array<{
            id: number;
            sku: string;
            price: string;
            stock: number;
            isDefault: boolean;
            attributes: Record<string, string>;
          }>;
        }>(
          'GET',
          api + '/products/' + configurableProduct.id,
          {
            token: buyer,
          },
        );

        assert.equal(details.status, 200);
        assert.equal(details.body.categoryId, category.body.id);
        assert.equal(details.body.attributes.length, 2);

        assert.equal(
          details.body.attributes.find(
            (attribute) => attribute.name === 'Color',
          )?.affectsStock,
          true,
        );

        assert.equal(
          details.body.attributes.find(
            (attribute) => attribute.name === 'Material',
          )?.affectsStock,
          false,
        );

        assert.equal(details.body.variants.length, 2);

        const blackVariant = details.body.variants.find(
          (variant) => variant.sku === 'MOUSE-BLACK',
        )!;

        const whiteVariant = details.body.variants.find(
          (variant) => variant.sku === 'MOUSE-WHITE',
        )!;

        blackVariantId = blackVariant.id;
        whiteVariantId = whiteVariant.id;

        assert.equal(blackVariant.price, '30.00');
        assert.equal(blackVariant.stock, 4);
        assert.equal(blackVariant.isDefault, true);

        assert.deepEqual(
          blackVariant.attributes,
          { Color: 'Black' },
        );

        assert.equal(whiteVariant.price, '35.00');
        assert.equal(whiteVariant.stock, 6);
        assert.equal(whiteVariant.isDefault, false);

        assert.deepEqual(
          whiteVariant.attributes,
          { Color: 'White' },
        );

        // Reject a non-stock attribute inside a variant.
        const invalidVariant = await request(
          'POST',
          api + '/admin/products',
          {
            token: admin,
            body: {
              title: 'Invalid Product',
              subtitle: 'Invalid variant configuration',
              price: '10.00',
              attributes: [
                {
                  name: 'Material',
                  inputType: 'select',
                  affectsStock: false,
                  isRequired: true,
                  options: ['Plastic', 'Metal'],
                },
              ],
              variants: [
                {
                  price: '10.00',
                  stock: 2,
                  isDefault: true,
                  attributes: {
                    Material: 'Metal',
                  },
                },
              ],
            },
          },
        );

        assert.equal(invalidVariant.status, 400);

        assert.equal(
          (invalidVariant.body as { code: string }).code,
          'INVALID_VARIANT_ATTRIBUTE',
        );
      },
    );

    const add = <T = Cart>(
  token: string,
  productId: number | string,
  quantity: number,
) =>
  request<T>(
    'POST',
    api + '/cart/items',
    {
      token,
      body: {
        productId,
        quantity,
        userId: -100,
        total: 999,
      },
    },
  );

    const buy = (token: string) =>
      request<Order>(
        'POST',
        api + '/orders',
        {
          token,
          body: {
            ...checkoutBody,
            total: 0,
            deliveryAddress: 'Untrusted input',
          },
        },
      );

    const list = (token: string) =>
      request<Order[]>(
        'GET',
        api + '/orders',
        { token },
      );

    const cancel = (token: string, orderId: number) =>
      request<Order>(
        'POST',
        api + '/orders/' + orderId + '/cancel',
        { token },
      );

    const setStatus = (orderId: number, status: string) =>
      request<Order>(
        'PATCH',
        api + '/admin/orders/' + orderId + '/status',
        {
          token: admin,
          body: { status },
        },
      );

    await t.test(
      'cart quantity, current prices, ownership, validation, removal and clearing',
      async () => {
        assert.deepEqual(
          (
            await request('GET', api + '/cart', {
              token: buyer,
            })
          ).body,
          emptyCart,
        );

        assert.equal(
          (await add(buyer, '1.5', 1)).status,
          400,
        );

        assert.equal(
          (await add(buyer, product.id, 0)).status,
          422,
        );

        assert.equal(
          (await add(buyer, 2147483647, 1)).status,
          404,
        );

        assert.equal(
          (await add(buyer, product.id.toString(), 1)).status,
          200,
        );

        const added = await add(buyer, product.id, 2);

        assert.equal(added.status, 200);

        assert.deepEqual(
          added.body,
          await expectedCart([
            { product, quantity: 3 },
          ]),
        );

        const tooMany = await add<{ code: string }>(
  buyer,
  product.id,
  3,
);

        assert.equal(tooMany.status, 409);

       assert.equal(
  (tooMany.body as { code: string }).code,
  'OUT_OF_STOCK'
);

        const set = await request<Cart>(
          'PUT',
          api + '/cart/items/' + product.id,
          {
            token: buyer,
            body: {
              quantity: 2,
            },
          },
        );

        assert.deepEqual(
          set.body,
          await expectedCart([
            { product, quantity: 2 },
          ]),
        );

        assert.equal(await stock(product.id), 5);

        assert.deepEqual(
          (
            await request('GET', api + '/cart', {
              token: secondBuyer,
            })
          ).body,
          emptyCart,
        );

        assert.equal(
          (
            await request(
              'DELETE',
              api + '/cart/items/' + product.id,
              {
                token: secondBuyer,
              },
            )
          ).status,
          404,
        );

        await add(secondBuyer, product.id, 1);

        assert.deepEqual(
          (
            await request(
              'DELETE',
              api + '/cart/items/' + product.id,
              {
                token: secondBuyer,
              },
            )
          ).body,
          emptyCart,
        );

        await add(secondBuyer, product.id, 1);

        assert.deepEqual(
          (
            await request('DELETE', api + '/cart', {
              token: secondBuyer,
            })
          ).body,
          emptyCart,
        );

        assert.equal(
          (await add(buyer, secondProduct.id, 1)).status,
          200,
        );

        // Add the black variant with a customer-selected material.
        const blackAdded = await request<Cart>(
          'POST',
          api + '/cart/items',
          {
            token: secondBuyer,
            body: {
              variantId: blackVariantId,
              quantity: 2,
              selectedAttributes: {
                Material: 'Metal',
              },
            },
          },
        );

        assert.equal(blackAdded.status, 200);
        assert.equal(blackAdded.body.totalItems, 2);
        assert.equal(blackAdded.body.total, '60.00');

        assert.equal(
  blackAdded.body.items[0].variantId,
  String(blackVariantId),
);

        assert.deepEqual(
          blackAdded.body.items[0].variantAttributes,
          { Color: 'Black' },
        );

        assert.deepEqual(
          blackAdded.body.items[0].selectedAttributes,
          { Material: 'Metal' },
        );

        // Add the white variant separately.
        const whiteAdded = await request<Cart>(
          'POST',
          api + '/cart/items',
          {
            token: secondBuyer,
            body: {
              variantId: whiteVariantId,
              quantity: 1,
              selectedAttributes: {
                Material: 'Plastic',
              },
            },
          },
        );

        assert.equal(whiteAdded.status, 200);
        assert.equal(whiteAdded.body.totalItems, 3);
        assert.equal(whiteAdded.body.total, '95.00');

        // Invalid customer-selected option must be rejected.
        const invalidSelection = await request(
          'POST',
          api + '/cart/items',
          {
            token: secondBuyer,
            body: {
              variantId: blackVariantId,
              quantity: 1,
              selectedAttributes: {
                Material: 'Wood',
              },
            },
          },
        );

        assert.equal(invalidSelection.status, 400);

        // Stock must remain unchanged when adding items to the cart.
        const variantStocks = await db.query(
          `SELECT id, stock
           FROM product_variants
           WHERE product_id = $1
           ORDER BY id`,
          [configurableProduct.id],
        );

        assert.deepEqual(
          variantStocks.rows.map((row) => Number(row.stock)),
          [4, 6],
        );

        // Clear the second customer's cart for the following tests.
        assert.deepEqual(
          (
            await request('DELETE', api + '/cart', {
              token: secondBuyer,
            })
          ).body,
          emptyCart,
        );
      },
    );

    await t.test(
      'profile, checkout validation and late failure roll back all writes',
      async () => {
        assert.deepEqual(
          (
            await request('GET', api + '/me', {
              token: buyer,
            })
          ).body,
          customer,
        );

        const badAddress = await request(
          'PUT',
          api + '/me/address',
          {
            token: buyer,
            body: {
              address: '  ',
            },
          },
        );

        assert.equal(badAddress.status, 422);

        const updated = await request(
          'PUT',
          api + '/me/address',
          {
            token: buyer,
            body: {
              address: '  Delivery Street  ',
              userId: -100,
            },
          },
        );

        assert.deepEqual(updated.body, {
          ...customer,
          address: 'Delivery Street',
        });

       const secondCartBeforeCheckout = await request(
  'GET',
  api + '/cart',
  { token: secondBuyer },
);

const emptyCheckout = await buy(secondBuyer);



assert.equal(emptyCheckout.status, 409);

        assert.equal(
          (
            await request('POST', api + '/orders', {
              token: buyer,
              body: {
                paymentMethod: 'Other',
              },
            })
          ).status,
          422,
        );

        await db.query(
          'UPDATE users SET address = NULL WHERE id = $1',
          [customer.id],
        );

        assert.equal(
          (await buy(buyer)).status,
          422,
        );

        await request('PUT', api + '/me/address', {
          token: buyer,
          body: {
            address: 'Delivery Street',
          },
        });

        await setStock(product.id, 1);

        assert.equal(
          (await buy(buyer)).status,
          409,
        );

        await setStock(product.id, 5);

        await db.query(`
          CREATE FUNCTION fail_cart_clear()
          RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            RAISE EXCEPTION 'test rollback';
          END $$;

          CREATE TRIGGER fail_cart_clear
          BEFORE DELETE ON cart_items
          FOR EACH ROW
          EXECUTE FUNCTION fail_cart_clear();
        `);

        try {
          const failure = await buy(buyer);

          assert.equal(failure.status, 500);

          assert.deepEqual(failure.body, {
            message: 'The store could not complete the request. Please try again.',
            code: 'INTERNAL_ERROR',
          });

          assert.equal(await stock(product.id), 5);
          assert.equal(await stock(secondProduct.id), 2);

          assert.equal(
            (
              await db.query(
                'SELECT COUNT(*) AS count FROM order_items',
              )
            ).rows[0].count,
            '0',
          );

          assert.deepEqual(
            (await list(buyer)).body,
            [],
          );

          assert.deepEqual(
            (
              await request('GET', api + '/cart', {
                token: buyer,
              })
            ).body,
            await expectedCart([
              { product, quantity: 2 },
              { product: secondProduct, quantity: 1 },
            ]),
          );
        } finally {
          await db.query(
            'DROP TRIGGER fail_cart_clear ON cart_items',
          );

          await db.query(
            'DROP FUNCTION fail_cart_clear()',
          );
        }
      },
    );

    await t.test(
      'concurrent checkout creates one exact order and preserves snapshots',
      async () => {
        const results = await Promise.all([
          buy(buyer),
          buy(buyer),
        ]);

        assert.deepEqual(
          results.map((result) => result.status).sort(),
          [201, 409],
        );

        order = results.find(
          (result) => result.status === 201,
        )!.body;

        const { items: snapshots, ...placedOrder } = order;
        assert.deepEqual(placedOrder, {
  id: order.id,
  email: credentials.email,
  recipient: credentials.name,
  total: '200.46',
  status: 'Pending',
  payment_method: 'Cash on Delivery',
  payment_status: 'Pending',
  currency: 'PKR',
  canCancel: true,
  deliveryAddress: 'Delivery Street',
  deliveryStaffId: null,
  deliveryStaffName: null,
  createdAt: placedOrder.createdAt,
  tracking: [],
  refundStatus: null,
  invoice: { subtotal: '0.40', deliveryFee: '200.00', taxRateBps: 1500, taxAmount: '0.06', total: '200.46' },
});
        assert.deepEqual(snapshots.map(({ name, quantity }) => ({ name, quantity })), [
    { name: product.title, quantity: 2 },
    { name: secondProduct.title, quantity: 1 },
  ]);

        assert.equal(await stock(product.id), 3);
        assert.equal(await stock(secondProduct.id), 1);

        assert.deepEqual(
          (
            await request('GET', api + '/cart', {
              token: buyer,
            })
          ).body,
          emptyCart,
        );

        assert.deepEqual(
          (await list(buyer)).body,
          [order],
        );

        assert.deepEqual(
          (await list(secondBuyer)).body,
          [],
        );

        assert.equal(
          (await cancel(secondBuyer, order.id)).status,
          404,
        );

        await request('PUT', api + '/me/address', {
          token: buyer,
          body: {
            address: 'New address',
          },
        });

        await request(
          'PATCH',
          api + '/admin/products/' + product.id,
          {
            token: admin,
            body: {
              title: 'New title',
              price: 55,
            },
          },
        );

        assert.deepEqual(
          (await list(buyer)).body,
          [order],
        );

        const snapshot = (
          await db.query(
            `SELECT o.delivery_address, o.payment_method,
                    i.name, i.unit_price, i.variant_id, i.variant_snapshot
             FROM orders o
             JOIN order_items i ON i.order_id = o.id
             WHERE o.id = $1 AND i.product_id = $2`,
            [order.id, product.id],
          )
        ).rows[0];

        assert.equal(snapshot.delivery_address, 'Delivery Street');
        assert.equal(snapshot.payment_method, 'Cash on Delivery');
        assert.equal(snapshot.name, 'Headphones');
        assert.equal(snapshot.unit_price, '0.10');

        assert.equal(
          Number(snapshot.variant_id),
          await defaultVariantId(product.id),
        );

        assert.deepEqual(snapshot.variant_snapshot, []);
      },
    );

    await t.test(
      'concurrent customer cancellation restores stock once and deleted products preserve history',
      async () => {
        const deletion = await request(
          'DELETE',
          api + '/admin/products/' + secondProduct.id,
          {
            token: admin,
          },
        );

        assert.equal(deletion.status, 204);
        assert.equal(deletion.body, null);
        assert.equal(await stock(secondProduct.id), undefined);

        assert.equal(
          (
            await request(
              'DELETE',
              api + '/admin/products/' + secondProduct.id,
              {
                token: admin,
              },
            )
          ).status,
          404,
        );

        const results = await Promise.all([
          cancel(buyer, order.id),
          cancel(buyer, order.id),
        ]);

        assert.deepEqual(
          results.map((result) => result.status).sort(),
          [200, 409],
        );

        assert.deepEqual(
          (await list(buyer)).body,
          [results.find((result) => result.status === 200)!.body],
        );

        assert.equal(await stock(product.id), 5);

        assert.deepEqual(
          (
            await db.query(
              `SELECT product_id, name, unit_price, variant_id
               FROM order_items
               WHERE order_id = $1
               ORDER BY id`,
              [order.id],
            )
          ).rows[1],
          {
            product_id: null,
            name: secondProduct.title,
            unit_price: '0.20',
            variant_id: null,
          },
        );

        assert.equal(
          (await setStatus(order.id, 'Cancelled')).status,
          200,
        );

        assert.equal(await stock(product.id), 5);

        assert.equal(
          (await setStatus(order.id, 'Pending')).status,
          409,
        );
      },
    );

    await t.test(
      'competing customers, admin transitions, idempotent admin cancellation and logout',
      async () => {
        await request(
          'PATCH',
          api + '/admin/products/' + product.id,
          {
            token: admin,
            body: {
              stock: 1,
            },
          },
        );

        assert.equal(await stock(product.id), 1);

        await Promise.all([
          add(buyer, product.id, 1),
          add(secondBuyer, product.id, 1),
        ]);

        const competing = await Promise.all([
          buy(buyer),
          buy(secondBuyer),
        ]);

        assert.deepEqual(
          competing.map((result) => result.status).sort(),
          [201, 409],
        );

        assert.equal(await stock(product.id), 0);

        const winner = competing.find(
          (result) => result.status === 201,
        )!.body;

        const owner =
          winner.email === credentials.email
            ? buyer
            : secondBuyer;

        const adminOrders = await request<Order[]>(
          'GET',
          api + '/admin/orders',
          {
            token: admin,
          },
        );

        assert.deepEqual(
          adminOrders.body.map((row) => row.id),
          [winner.id, order.id],
        );

        assert(
          adminOrders.body.every(
            (row) => row.canCancel === false,
          ),
        );

        assert.equal(
          (await setStatus(winner.id, 'completed')).status,
          422,
        );

        assert.equal(
          (await setStatus(winner.id, 'Completed')).status,
          409,
        );

        const processing = await setStatus(winner.id, 'Processing');
        assert.equal(processing.body.status, 'Processing');
        assert.equal(processing.body.canCancel, false);
        assert.equal((await list(owner)).body.find((row) => row.id === winner.id)?.canCancel, true);

        assert.equal(
          (await cancel(owner, winner.id)).status,
          200,
        );

        const adminCancels = await Promise.all([
          setStatus(winner.id, 'Cancelled'),
          setStatus(winner.id, 'Cancelled'),
        ]);

        assert.deepEqual(
          adminCancels.map((result) => result.status),
          [200, 200],
        );

        assert.equal(await stock(product.id), 1);

        await request('DELETE', api + '/cart', {
          token: buyer,
        });

        await add(buyer, product.id, 1);

        const finalOrder = (await buy(buyer)).body;

        assert.equal(
          (await setStatus(finalOrder.id, 'Processing')).status,
          200,
        );

        assert.equal(
          (await setStatus(finalOrder.id, 'Completed')).body.status,
          'Completed',
        );

        assert.equal(
          (await setStatus(finalOrder.id, 'Cancelled')).status,
          409,
        );

        assert.equal(
          (await cancel(buyer, finalOrder.id)).status,
          409,
        );

        const logout = await request(
          'POST',
          api + '/auth/logout',
          {
            token: buyer,
          },
        );

        assert.equal(logout.status, 204);
        assert.equal(logout.body, null);

        assert.equal(
          (await request('GET', api + '/me', {
            token: buyer,
          })).status,
          401,
        );

        assert.equal(
          (
            await db.query(
              'SELECT 1 FROM sessions WHERE token_hash = $1',
              [tokenHash(buyer)],
            )
          ).rowCount,
          0,
        );
      },
    );
    await t.test(
      'Safepay webhook verifies signatures, confirms payment and handles duplicates',
      async () => {
        const variantId = await defaultVariantId(product.id);

        // Create a pending online order for testing.
        const orderResult = await db.query<{ id: number }>(
          `INSERT INTO orders (
             user_id,
             total,
             status,
             delivery_address,
             payment_method,
             payment_status,
             currency,
             payment_reference,
             created_at
           )
           VALUES ($1, 12.34, 'Pending', 'Test address',
                   'Credit Card', 'Pending', 'PKR',
                   'test-tracker-token', now())
           RETURNING id`,
          [customer.id],
        );

        const testOrderId = orderResult.rows[0].id;

        await db.query(
          `INSERT INTO order_items (
             order_id, product_id, variant_id,
             name, quantity, unit_price
           )
           VALUES ($1, $2, $3, $4, 1, 12.34)`,
          [testOrderId, product.id, variantId, product.title],
        );

        // Three items in the cart; one was ordered.
        await db.query(
          `INSERT INTO cart_items (
             user_id, product_id, variant_id, quantity
           )
           VALUES ($1, $2, $3, 3)
           ON CONFLICT (user_id, variant_id)
           DO UPDATE SET quantity = 3`,
          [customer.id, product.id, variantId],
        );

        const payload = {
          token: randomUUID(),
          merchant_api_key: process.env.SAFEPAY_API_KEY,
          type: 'payment.succeeded',
          data: {
            tracker: 'test-tracker-token',
            state: 'TRACKER_ENDED',
            amount: 1234,
            currency: 'PKR',
            metadata: {
              order_id: String(testOrderId),
            },
          },
        };

        // A fake signature must be rejected.
        const invalidSignature = await sendSafepayWebhook(
          payload,
          '0'.repeat(128),
        );

        assert.equal(invalidSignature.status, 401);
                // A webhook without a signature must be rejected.
        const missingSignature = await request(
          'POST',
          '/api/webhooks/safepay',
          {
            raw: JSON.stringify(payload),
          },
        );

        assert.equal(missingSignature.status, 400);
                // A webhook with the wrong merchant API key must be rejected.
        const wrongMerchantPayload = {
          ...payload,
          token: randomUUID(),
          merchant_api_key: 'wrong-merchant-api-key',
        };

        const wrongMerchant = await sendSafepayWebhook(
          wrongMerchantPayload,
        );

        assert.equal(wrongMerchant.status, 400);
        assert.deepEqual(wrongMerchant.body, {
          message: 'Invalid Safepay event.',
        });
                // Non-success events must be acknowledged but not processed.
        const unsuccessfulPayload = {
          ...payload,
          token: randomUUID(),
          type: 'payment.failed',
        };

        const unsuccessful = await sendSafepayWebhook(
          unsuccessfulPayload,
        );

        assert.equal(unsuccessful.status, 200);
        assert.deepEqual(unsuccessful.body, {
          received: true,
          processed: false,
        });
        assert.deepEqual(missingSignature.body, {
          message: 'Invalid webhook request.',
        });
        // A valid signature must confirm the payment.
        const paid = await sendSafepayWebhook(payload);

        assert.equal(paid.status, 200);
        assert.deepEqual(paid.body, {
          received: true,
          paid: true,
        });

        const savedOrder = await db.query(
          `SELECT payment_status
           FROM orders
           WHERE id = $1`,
          [testOrderId],
        );

        assert.equal(
          savedOrder.rows[0].payment_status,
          'Paid',
        );

        // Only the ordered quantity should be removed.
        const remainingCart = await db.query(
          `SELECT quantity
           FROM cart_items
           WHERE user_id = $1 AND variant_id = $2`,
          [customer.id, variantId],
        );

        assert.equal(
          Number(remainingCart.rows[0].quantity),
          2,
        );

        // Replaying the same event must not process it again.
        const duplicate = await sendSafepayWebhook(payload);

        assert.equal(duplicate.status, 200);
        assert.deepEqual(duplicate.body, {
          received: true,
          duplicate: true,
        });
        // A cancelled order must never become paid.
const cancelledOrderResult = await db.query<{ id: number }>(
  `INSERT INTO orders (
     user_id,
     total,
     status,
     delivery_address,
     payment_method,
     payment_status,
     currency,
     payment_reference,
     created_at
   )
   VALUES ($1, 12.34, 'Cancelled', 'Test address',
           'Credit Card', 'Failed', 'PKR',
           'cancelled-tracker-token', now())
   RETURNING id`,
  [customer.id],
);

const cancelledOrderId = cancelledOrderResult.rows[0].id;

const cancelledPayload = {
  ...payload,
  token: randomUUID(),
  data: {
    ...payload.data,
    tracker: 'cancelled-tracker-token',
    metadata: {
      order_id: String(cancelledOrderId),
    },
  },
};

const cancelledResponse =
  await sendSafepayWebhook(cancelledPayload);

assert.equal(cancelledResponse.status, 200);
assert.deepEqual(cancelledResponse.body, {
  received: true,
  paid: false,
  cancelledOrder: true,
  refundRequired: true,
  message: 'Payment requires manual refund reconciliation.',
});

const cancelledStatus = await db.query(
  `SELECT status, payment_status
   FROM orders
   WHERE id = $1`,
  [cancelledOrderId],
);

assert.deepEqual(cancelledStatus.rows[0], {
  status: 'Cancelled',
  payment_status: 'Failed',
});
      },
    );
    await t.test('category validation, verified galleries, and independent option stock', async (t) => {
      buyer = (await login(credentials.email)).body.token;
      const categoryPath = api + '/admin/categories';
      assert.equal((await request('POST', categoryPath, { token: buyer, body: { name: 'Video' } })).status, 403);
      assert.equal((await request('POST', categoryPath, { token: admin, body: { name: '   ' } })).status, 422);
      const category = await request<{ id: string }>('POST', categoryPath, {
        token: admin, body: { name: ' Video ' },
      });
      assert.equal(category.status, 201);
      assert.equal((await request('POST', categoryPath, { token: admin, body: { name: 'Video' } })).status, 409);
      const categories = await request<Array<{ id: string; name: string }>>('GET', api + '/categories', { token: buyer });
      assert(categories.body.some((item) => item.id === category.body.id && item.name === 'Video'));

      const title = 'Studio Headphones';
      const subtitle = 'Studio monitoring headphones';
      const black = 'https://example.test/black-front.png';
      const blackSide = 'https://example.test/black-side.png';
      const white = 'https://example.test/white.png';
      const settings = {
        GEMINI_API_KEY: 'test-key',
        CLOUDINARY_CLOUD_NAME: 'test-cloud',
        CLOUDINARY_API_KEY: 'test-key',
        CLOUDINARY_API_SECRET: 'test-secret',
      };
      const previous = Object.keys(settings).map((name) => [name, process.env[name]] as const);
      Object.assign(process.env, settings);
      t.after(() => {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      });
      const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pFEAAAAASUVORK5CYII=', 'base64');
      const imageBase64 = buffer.toString('base64');
      const realFetch = globalThis.fetch;
      let calls = 0;
      let variantMatch: boolean | null = false;
      let timeout = false;
      t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === '127.0.0.1') return realFetch(input, init);
        assert.equal(url.hostname, 'generativelanguage.googleapis.com');
        calls++;
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body);
        assert(raw.includes(title));
        assert(raw.includes('Black'));
        assert(raw.includes(imageBase64.replace(/=/g, '')));
        if (timeout) throw new DOMException('Timed out', 'TimeoutError');
        return Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify({
            nameMatch: true, descriptionMatch: true, variantMatch,
            status: variantMatch === true ? 'match' : variantMatch === false ? 'mismatch' : 'uncertain',
            confidence: 96, detectedObject: 'Headphones', explanation: 'Studied the headphones.',
          }) }] } }],
        });
      });
      const cloud = t.mock.method(cloudinary.uploader, 'upload', async (data: string) => {
        assert.equal(data, 'data:image/png;base64,' + imageBase64);
        return { secure_url: black };
      });
      const verify = (token: string, data = imageBase64) =>
        request<{ status?: string; url?: string; code?: string }>('POST', api + '/admin/products/verify-image', {
          token, body: { title, description: subtitle, variantName: 'Black', imageBase64: data, mimeType: 'image/png' },
        });
      assert.equal((await verify(buyer)).status, 403);
      assert.equal((await verify(admin, 'bm90LWltYWdl')).body.code, 'INVALID_IMAGE_TYPE');
      assert.equal(calls, 0);
      assert.equal((await verify(admin)).body.status, 'mismatch');
      variantMatch = null;
      assert.equal((await verify(admin)).body.status, 'uncertain');
      assert.equal(cloud.mock.callCount(), 0);
      timeout = true;
      const unavailable = await verify(admin);
      assert.equal(unavailable.body.code, 'AI_VERIFICATION_FAILED');
      assert.equal(unavailable.status, 504);
      timeout = false;
      variantMatch = true;
      assert.equal((await verify(admin)).body.url, black);
      assert.equal((await verify(admin)).body.url, black);
      assert.equal(calls, 4);
      assert.equal(cloud.mock.callCount(), 1);

      await approval(blackSide, title, subtitle, 'Black');
      await approval(white, title, subtitle, 'White');
      const payload = {
        title, subtitle, price: 20, priceMode: 'perVariant', categoryId: category.body.id,
        variants: [
          { name: 'Black', sku: 'STUDIO-B', price: 20, stock: 4, isDefault: true, images: [black, blackSide] },
          { name: 'White', sku: 'STUDIO-W', price: 24, stock: 8, isDefault: false, images: [white] },
        ],
      };
      const create = (body: object) => request<Product>('POST', api + '/admin/products', { token: admin, body });
      assert.equal((await create({ ...payload, images: [black] })).status, 422);
      assert.equal((await create({ ...payload, variants: [
        { ...payload.variants[0], images: [white] }, payload.variants[1],
      ] })).status, 422);
      const created = await create(payload);
      assert.equal(created.status, 201);
      assert.equal(created.body.stock, 12);
      const productId = created.body.id;

      const details = () => request<{ variants: Array<{
        id: number; name: string; price: string; stock: number; images: Array<{ url: string }>;
      }> }>('GET', api + '/products/' + productId, { token: buyer });
      const before = (await details()).body.variants;
      assert.equal(before[0].name, 'Black');
      assert.deepEqual(before[0].images.map((image) => image.url), [black, blackSide]);
      assert.deepEqual(before[1].images.map((image) => image.url), [white]);

      const patch = (body: object) =>
        request<Product>('PATCH', api + '/admin/products/' + productId, { token: admin, body });
      assert.equal((await patch({ title: 'Other headphones' })).status, 422);
      assert.equal((await patch({ variants: [{ id: before[0].id, name: 'Blue' }] })).status, 422);
      assert.equal((await patch({ variants: [{ id: before[0].id, images: [white] }] })).status, 422);
      assert.equal((await patch({ variants: [{ id: before[0].id, stock: 7, expectedStock: 3 }] })).status, 409);
      const updated = await patch({ variants: [{ id: before[0].id, images: [blackSide], stock: 5, expectedStock: 4 }] });
      assert.equal(updated.status, 200);
      assert.equal(updated.body.stock, 13);
      const after = (await details()).body.variants;
      assert.deepEqual(after[0].images.map((image) => image.url), [blackSide]);
      assert.deepEqual(after[1], before[1]);

      const filtered = api + '/products?categoryId=' + category.body.id;
      assert.equal((await request('GET', api + '/products?categoryId=bad', { token: buyer })).status, 400);
      const results = await request<Product[]>('GET', filtered + '&search=studio', { token: buyer });
      assert.deepEqual(results.body.map((item) => item.id), [productId]);
      assert.deepEqual((await request('GET', filtered + '&search=mouse', { token: buyer })).body, []);

      assert.equal((await request('DELETE', api + '/cart', { token: buyer })).status, 200);
      const addVariant = (quantity: number) => request<Cart>('POST', api + '/cart/items', {
        token: buyer, body: { variantId: before[1].id, quantity },
      });
      assert.equal((await addVariant(9)).status, 409);
      const cart = await addVariant(2);
      assert.equal(cart.status, 200);
      assert.equal(String(cart.body.items[0].variantId), String(before[1].id));
      assert.equal(cart.body.items[0].product.image, white);
      const order = await buy(buyer);
      assert.equal(order.status, 201);
      const saved = await db.query(
        'SELECT variant_id, variant_snapshot FROM order_items WHERE order_id = $1',
        [order.body.id],
      );
      assert.equal(String(saved.rows[0].variant_id), String(before[1].id));
      assert.deepEqual(saved.rows[0].variant_snapshot, [{ name: 'Option', value: 'White' }]);
      assert.equal((await details()).body.variants[1].stock, 6);

      const review = (token: string | undefined, rating: number) =>
        request('PUT', api + '/products/' + productId + '/review', { token, body: { rating } });
      type Metrics = Product & { rating: number | null; reviewCount: number; soldToday: number };
      const metrics = async () => (await request<Metrics[]>('GET', filtered, { token: buyer })).body[0];
      assert.equal((await review(undefined, 5)).status, 401);
      assert.equal((await review(admin, 5)).status, 403);
      assert.equal((await review(buyer, 0)).status, 422);
      assert.equal((await review(buyer, 5)).status, 403);
      assert.equal((await metrics()).rating, null);
      assert.equal((await metrics()).soldToday, 0);
      assert.equal((await setStatus(order.body.id, 'Processing')).status, 200);
      assert.equal((await setStatus(order.body.id, 'Completed')).status, 200);
      assert.equal((await review(buyer, 5)).status, 200);

      // Orders on either side of the store's midnight and across payment states.
      const placed = await db.query(
        `WITH fixtures (method, status, payment, offset_seconds, units) AS (VALUES
           ('Credit Card', 'Pending', 'Paid', 0, 3),
           ('Credit Card', 'Pending', 'Paid', -1, 20),
           ('Credit Card', 'Cancelled', 'Paid', 0, 30),
           ('Credit Card', 'Pending', 'Failed', 0, 40),
           ('Credit Card', 'Pending', 'Pending', 0, 50),
           ('Cash on Delivery', 'Completed', 'Pending', 86400, 60)
         ), inserted AS (
           INSERT INTO orders
             (user_id, total, status, delivery_address, payment_method, payment_status, created_at)
           SELECT $1, units, status, 'Fixture', method, payment,
             (date_trunc('day', now() AT TIME ZONE 'Asia/Karachi')
              + offset_seconds * interval '1 second') AT TIME ZONE 'Asia/Karachi'
           FROM fixtures RETURNING id, total
         )
         INSERT INTO order_items (order_id, product_id, variant_id, name, quantity, unit_price)
         SELECT id, $2, $3, $4, total::integer, 1 FROM inserted`,
        [customer.id, productId, before[1].id, title],
      );
      assert.equal(placed.rowCount, 6);
      const summary = await metrics();
      assert.equal(summary.soldToday, 5);
      assert.equal(summary.rating, 5);
      assert.equal(summary.reviewCount, 1);
      assert.equal((await review(buyer, 4)).status, 200);
      assert.equal((await metrics()).rating, 4);
      assert.equal((await metrics()).reviewCount, 1);
    });
    await t.test('existing product variant append, image fallbacks and recommendations', async () => {
      type Gallery = Product & {
        mainImage: string | null;
        categoryId: string;
        variants: Array<{ id: number; name: string; stock: number; price: string; isActive: boolean }>;
      };
      const details = (productId: number) =>
        request<Gallery>('GET', api + '/products/' + productId, { token: buyer });
      const catalogProduct = await request<Gallery[]>(
        'GET', api + '/products?search=Studio%20Headphones', { token: buyer },
      );
      const item = (await details(catalogProduct.body[0].id)).body;
      assert.equal(item.mainImage, null);
      assert.equal(item.image, 'https://example.test/black-side.png');
      assert.equal(catalogProduct.body[0].image, item.image);
      const blue = 'https://example.test/blue-studio.png';
      const black = item.variants[0];
      await approval(blue, item.title, item.subtitle, 'Blue');
      const patch = (productId: number, body: object) =>
        request<Product>('PATCH', api + '/admin/products/' + productId, { token: admin, body });
      const draft = { name: 'Blue', sku: 'STUDIO-W', price: 25, stock: 3, images: [blue] };
      assert.equal((await patch(item.id, { variants: [draft] })).status, 409);
      assert.deepEqual((await details(item.id)).body.variants, item.variants);
      assert.equal((await patch(item.id, { variants: [{ ...draft, sku: 'STUDIO-BLUE' },
        { id: black.id, price: 22, stock: 3, expectedStock: 5 }] })).status, 200);
      const updated = (await details(item.id)).body;
      assert.equal(updated.variants[0].id, black.id);
      assert.equal(updated.variants[0].stock, 3);
      assert.deepEqual(updated.variants[1], item.variants[1]);
      assert.equal(updated.variants[2].name, 'Blue');
      assert(!item.variants.some((variant) => variant.id === updated.variants[2].id));

      const main = 'https://example.test/studio-main.png';
      await approval(main, item.title, item.subtitle);
      assert.equal((await patch(item.id, { images: [main] })).body.image, main);
      assert.equal((await details(item.id)).body.mainImage, main);
      assert.equal((await request('DELETE', api + '/cart', { token: buyer })).status, 200);
      const selected = await request<Cart>('POST', api + '/cart/items', {
        token: buyer, body: { variantId: updated.variants[2].id, quantity: 1 },
      });
      assert.equal(selected.body.items[0].product.image, blue);
      assert.equal((await patch(item.id, { variants: [{ id: updated.variants[2].id, isActive: false }] })).status, 200);
      assert.equal((await buy(buyer)).status, 409);
      assert.equal((await patch(item.id, { variants: [{ id: updated.variants[2].id, isActive: true }] })).status, 200);

      const legacy = await db.query<{ id: number }>(
        "INSERT INTO products(title, subtitle, price, stock, category_id) VALUES ('Legacy cable','USB cable',20,0,$1) RETURNING id",
        [item.categoryId],
      );
      const legacyId = legacy.rows[0].id;
      const legacyPhoto = 'https://example.test/cable.png';
      await approval(legacyPhoto, 'Legacy cable', 'USB cable', 'Black');
      assert.equal((await patch(legacyId, { variants: [
        { name: 'Black', sku: 'LEGACY-CABLE', stock: 3, price: 20, images: [legacyPhoto] },
      ] })).status, 200);
      assert.equal((await details(legacyId)).body.image, legacyPhoto);
      const recommended = await request<Array<Product & { quickAddVariantId: string }>>(
        'GET', api + '/cart/recommendations', { token: buyer },
      );
      assert.equal(recommended.status, 200);
      assert.equal(recommended.body[0].id, legacyId);
      assert.equal(recommended.body[0].image, legacyPhoto);
      assert(recommended.body[0].quickAddVariantId);
      assert(recommended.body.every((entry) => entry.id !== item.id && entry.stock > 0));
      assert.equal(new Set(recommended.body.map((entry) => entry.id)).size, recommended.body.length);
      assert.equal((await request('GET', api + '/cart/recommendations', { token: admin })).status, 403);
    });

    await t.test('store invoices, delivery permissions, order tracking, and written reviews', async () => {
      type DeliveryOrder = Order & {
        invoice: { subtotal: string; taxAmount: string; deliveryFee: string; total: string };
        tracking: Array<{ status: string }>; deliveryStaffName: string;
        items: Array<{ image: string; productId: number }>;
      };
      const settingsPath = api + '/store-settings';
      const settings = await request<Record<string, unknown>>('GET', settingsPath);
      assert.equal(settings.body.deliveryFee, '200.00');
      assert.equal(settings.body.deliveryName, 'Hyper Delivery');
      const putSettings = (token: string, body: object) =>
        request('PUT', api + '/admin/store-settings', { token, body });
      assert.equal((await putSettings(buyer, settings.body)).status, 403);
      assert.equal((await putSettings(admin, { ...settings.body, phone: 'broken' })).status, 422);
      assert.equal((await putSettings(admin, { ...settings.body, deliveryFee: '-1' })).status, 422);
      assert.equal((await putSettings(admin, { ...settings.body, deliveryFee: '175.05' })).status, 200);
      const axios = require('node:module').createRequire(require.resolve('@sfpy/node-core'))('axios').default;
      const originalAdapter = axios.defaults.adapter;
      let cardAmount: number | undefined;
      axios.defaults.adapter = async (config: { url: string; data: string }) => {
        const passport = config.url.endsWith('/passport/v1/token');
        if (!passport) {
          const payload = JSON.parse(config.data);
          assert.equal(payload.currency, 'PKR');
          cardAmount = payload.amount;
        }
        return {
          status: 200, statusText: 'OK', headers: {}, config,
          data: { data: passport ? 'passport-fixture' : { tracker: { token: 'card-invoice-fixture' } } },
        };
      };
      try {
        const card = await request<DeliveryOrder>('POST', api + '/orders', {
          token: buyer, body: { paymentMethod: 'Credit Card', expectedTotal: '201.30' },
        });
        assert.equal(card.status, 201, JSON.stringify(card.body));
        assert.equal(cardAmount, 20130);
        assert.deepEqual(card.body.invoice, {
          subtotal: '25.00', taxAmount: '1.25', taxRateBps: 500, deliveryFee: '175.05', total: '201.30',
        });
        assert.equal((await cancel(buyer, card.body.id)).status, 200);
      } finally {
        axios.defaults.adapter = originalAdapter;
      }
      const stale = await request('POST', api + '/orders', { token: buyer,
        body: { paymentMethod: 'Cash on Delivery', expectedTotal: '999.00' } });
      assert.equal(stale.status, 409);
      assert.equal((stale.body as { code: string }).code, 'INVOICE_CHANGED');
      const placed = await request<DeliveryOrder>('POST', api + '/orders', { token: buyer, body: checkoutBody });
      assert.equal(placed.status, 201);
      assert.deepEqual(placed.body.invoice, {
        subtotal: '25.00', taxAmount: '3.75', taxRateBps: 1500, deliveryFee: '175.05', total: '203.80',
      });
      assert.equal(placed.body.items[0].image, 'https://example.test/blue-studio.png');
      assert.equal((await putSettings(admin, { ...settings.body, deliveryFee: '50.00' })).status, 200);
      const stored = await request<DeliveryOrder[]>('GET', api + '/orders', { token: buyer });
      assert.deepEqual(stored.body.find((entry) => entry.id === placed.body.id)?.invoice, placed.body.invoice);

      const staffPath = api + '/admin/delivery-staff';
      const createStaff = (token: string, email: string) => request<{ id: number }>('POST', staffPath,
        { token, body: { name: 'Delivery fixture', email, password: credentials.password } });
      assert.equal((await createStaff(buyer, 'denied@example.test')).status, 403);
      const first = await createStaff(admin, 'delivery@example.test');
      const second = await createStaff(admin, 'other.delivery@example.test');
      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      const staff = (await login('delivery@example.test')).body.token;
      const other = (await login('other.delivery@example.test')).body.token;
      const orderId = placed.body.id;
      const deliveryPath = api + '/delivery/orders';
      const assigned = (token: string) => request<DeliveryOrder[]>('GET', deliveryPath, { token });
      const assign = (token: string, staffId: number) => request('PUT',
        api + '/admin/orders/' + orderId + '/delivery', { token, body: { staffId } });
      const advance = (token: string, status: string) => request<DeliveryOrder>('PATCH',
        deliveryPath + '/' + orderId + '/status', { token, body: { status } });
      assert.equal((await assigned(buyer)).status, 403);
      assert.equal((await assigned(admin)).status, 403);
      assert.equal((await request('GET', staffPath, { token: staff })).status, 403);
      assert.equal((await request('GET', api + '/admin/orders', { token: staff })).status, 403);
      assert.equal((await putSettings(staff, settings.body)).status, 403);
      assert.equal((await assign(buyer, first.body.id)).status, 403);
      assert.equal((await assign(admin, customer.id)).status, 422);
      assert.equal((await assign(admin, first.body.id)).status, 200);
      assert.deepEqual((await assigned(staff)).body.map((entry) => entry.id), [orderId]);
      assert.deepEqual((await assigned(other)).body, []);
      assert.equal((await advance(other, 'Shipped')).status, 404);
      assert.equal((await advance(staff, 'Cancelled')).status, 422);
      assert.equal((await advance(staff, 'Shipped')).status, 409);
      assert.equal((await setStatus(orderId, 'Processing')).status, 200);
      assert.equal((await setStatus(orderId, 'Ready for Delivery')).status, 200);
      assert.equal((await advance(staff, 'Shipped')).body.status, 'Shipped');
      assert.equal((await cancel(buyer, orderId)).status, 409);
      const completed = await advance(staff, 'Completed');
      assert.equal(completed.status, 200);
      assert.deepEqual(completed.body.tracking.map((entry) => entry.status),
        ['Processing', 'Ready for Delivery', 'Shipped', 'Completed']);
      assert.equal((await assign(admin, second.body.id)).status, 409);
      const disabled = await request('PATCH', staffPath + '/' + first.body.id,
        { token: admin, body: { active: false } });
      assert.equal(disabled.status, 200);
      assert.equal((await assigned(staff)).status, 401);

      const productId = placed.body.items[0].productId;
      const reviewPath = api + '/products/' + productId + '/review';
      const review = (token: string, body: object) => request('PUT', reviewPath, { token, body });
      assert.equal((await review(secondBuyer, { rating: 5, body: 'Unverified' })).status, 403);
      assert.equal((await review(buyer, { rating: 5, body: 'Clear sound.' })).status, 200);
      assert.equal((await review(buyer, { rating: 4 })).status, 200);
      const details = await request<{ reviewCount: number; rating: number; soldToday: number;
        reviews: Array<{ body: string }>; myReview: string }>('GET', api + '/products/' + productId, { token: buyer });
      assert.equal(details.body.reviewCount, 1);
      assert.equal(details.body.rating, 4);
      assert.equal(details.body.myReview, 'Clear sound.');
      assert.equal(details.body.reviews[0].body, 'Clear sound.');
      assert.equal(details.body.soldToday, 6);
    });

    await t.test(
      'repeated failed login requests are throttled',
      async () => {
        let response;

        for (let i = 0; i < 11; i++) {
          response = await request(
            'POST',
            api + '/auth/login',
            {
              body: {
                email: 'unknown@example.test',
                password: 'wrong-passphrase',
              },
            },
          );

          assert([401, 429].includes(response.status));
        }

        assert.equal(response?.status, 429);

        assert.equal(
          (response?.body as { code: string }).code,
          'RATE_LIMITED',
        );

        assert(response?.headers.has('retry-after'));
      },
    );
  },
);
