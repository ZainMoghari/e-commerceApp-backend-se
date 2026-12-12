import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { outOfStock, withLockedCart } from '../utils/cart';
import { cents, decimal } from '../utils/money';
import { bodyObject, id, integer } from '../utils/validation';

export const cartRoutes = Router();
cartRoutes.use(authenticate, authorize('customer'));

interface CartRow {
  id: number;
  title: string;
  subtitle: string;
  price: string;
  image: string | null;
  stock: number;
  quantity: number;
}

async function readCart(client: Pool | PoolClient, userId: number) {
  const { rows } = await client.query<CartRow>(
    `SELECT p.id, p.title, p.subtitle, p.price, p.image, COALESCE(p.stock, 0) AS stock, c.quantity
     FROM cart_items c JOIN products p ON p.id = c.product_id
     WHERE c.user_id = $1 ORDER BY p.id`,
    [userId],
  );
  let total = 0n;
  let totalItems = 0;
  const items = rows.map(({ quantity, ...product }) => {
    totalItems += quantity;
    total += cents(product.price) * BigInt(quantity);
    return { product, quantity };
  });
  return { items, totalItems, total: items.length ? decimal(total) : 0 };
}

async function changeQuantity(userId: number, productId: number, quantity: number, add: boolean) {
  return withLockedCart(userId, async (client) => {
    const { rows: [product] } = await client.query<{ stock: number }>(
      'SELECT COALESCE(stock, 0) AS stock FROM products WHERE id = $1 FOR NO KEY UPDATE',
      [productId],
    );
    if (!product) throw new ApiError(404, 'Product not found.', 'PRODUCT_NOT_FOUND');
    const { rows: [item] } = await client.query<{ quantity: number }>(
      'SELECT quantity FROM cart_items WHERE user_id = $1 AND product_id = $2', [userId, productId],
    );
    if (!add && !item) throw new ApiError(404, 'Cart item not found.', 'CART_ITEM_NOT_FOUND');
    const newQuantity = add ? (item?.quantity ?? 0) + quantity : quantity;
    if (newQuantity > product.stock) throw outOfStock();
    await client.query(
      `INSERT INTO cart_items (user_id, product_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [userId, productId, newQuantity],
    );
    return readCart(client, userId);
  });
}

cartRoutes.get('/', async (_req, res) => {
  res.json(await readCart(database(), res.locals.session.user.id));
});

cartRoutes.post('/items', async (req, res) => {
  const body = bodyObject(req.body);
  res.json(await changeQuantity(
    res.locals.session.user.id, id(body.productId), integer(body.quantity, 'quantity', 1), true,
  ));
});

cartRoutes.put('/items/:productId', async (req, res) => {
  const body = bodyObject(req.body);
  res.json(await changeQuantity(
    res.locals.session.user.id, id(req.params.productId), integer(body.quantity, 'quantity', 1), false,
  ));
});

cartRoutes.delete('/items/:productId', async (req, res) => {
  const userId = res.locals.session.user.id;
  const productId = id(req.params.productId);
  const cart = await withLockedCart(userId, async (client) => {
    const result = await client.query(
      'DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2', [userId, productId],
    );
    if (!result.rowCount) throw new ApiError(404, 'Cart item not found.', 'CART_ITEM_NOT_FOUND');
    return readCart(client, userId);
  });
  res.json(cart);
});

cartRoutes.delete('/', async (_req, res) => {
  const userId = res.locals.session.user.id;
  const cart = await withLockedCart(userId, async (client) => {
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
    return readCart(client, userId);
  });
  res.json(cart);
});

