
import assert from 'node:assert/strict';
import {
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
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
    const previousSafepayEnv = {
  apiKey: process.env.SAFEPAY_API_KEY,
  webhookSecret: process.env.SAFEPAY_WEBHOOK_SECRET,
};

process.env.SAFEPAY_API_KEY = 'test-safepay-api-key';
process.env.SAFEPAY_WEBHOOK_SECRET = 'test-safepay-webhook-secret';

    await db.query(readFileSync('test/schema.sql', 'utf8'));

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
          image: 'images/headphone.png',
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
          [product, secondProduct],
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
            [product],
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

        assert.deepEqual(order, {
  id: order.id,
  email: credentials.email,
  total: '0.40',
  status: 'Pending',
  payment_method: 'Cash on Delivery',
  payment_status: 'Pending',
  currency: 'PKR',
  canCancel: true,
  items: [
    { name: product.title, quantity: 2 },
    { name: secondProduct.title, quantity: 1 },
  ],
});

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
          [
            {
              ...order,
              status: 'Cancelled',
              canCancel: false,
            },
          ],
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

        assert.deepEqual(
          (await setStatus(winner.id, 'Processing')).body,
          {
            ...winner,
            status: 'Processing',
            canCancel: false,
          },
        );

        assert.equal(
          (await cancel(owner, winner.id)).status,
          409,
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
