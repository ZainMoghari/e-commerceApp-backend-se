import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { database, transaction } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError, errorCode } from '../middleware/error.middleware';
import { outOfStock, withLockedCart } from '../utils/cart';
import { cents, decimal } from '../utils/money';
import { bodyObject, id } from '../utils/validation';

const statuses = ['Pending', 'Processing', 'Completed', 'Cancelled'] as const;
type Status = (typeof statuses)[number];
const paymentMethod = 'Cash on Delivery';
const adminTransitions: Record<Status, readonly Status[]> = {
  Pending: ['Processing', 'Cancelled'],
  Processing: ['Completed', 'Cancelled'],
  Completed: [],
  Cancelled: [],
};

interface OrderRow {
  id: number;
  email: string;
  items: Array<{ name: string; quantity: number }>;
  total: string;
  status: Status;
}

async function readOrders(client: Pool | PoolClient, userId: number | null, orderId?: number) {
  const { rows } = await client.query<OrderRow>(
    `SELECT o.id, u.email, o.total, o.status,
       COALESCE(json_agg(json_build_object('name', i.name, 'quantity', i.quantity) ORDER BY i.id)
         FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
     FROM orders o JOIN users u ON u.id = o.user_id
     LEFT JOIN order_items i ON i.order_id = o.id
     WHERE ($1::int IS NULL OR o.user_id = $1) AND ($2::int IS NULL OR o.id = $2)
     GROUP BY o.id, u.email
     ORDER BY o.created_at DESC NULLS LAST, o.id DESC`,
    [userId, orderId ?? null],
  );
  return rows.map((order) => ({ ...order, canCancel: userId !== null && order.status === 'Pending' }));
}

async function checkout(userId: number) {
  return withLockedCart(userId, async (client, customer) => {
    // Always take product locks in ID order, including when restoring stock on cancellation.
    const { rows: items } = await client.query<{ price: string; stock: number; quantity: number }>(
      `SELECT p.price, COALESCE(p.stock, 0) AS stock, c.quantity
       FROM cart_items c JOIN products p ON p.id = c.product_id
       WHERE c.user_id = $1 ORDER BY p.id FOR NO KEY UPDATE OF p`,
      [userId],
    );
    if (!items.length) throw new ApiError(409, 'Your cart is empty.', 'EMPTY_CART');
    if (!customer.address?.trim()) {
      throw new ApiError(422, 'Save a delivery address before placing an order.', 'ADDRESS_REQUIRED');
    }
    let total = 0n;
    for (const item of items) {
      if (item.quantity < 1 || item.quantity > item.stock) throw outOfStock();
      total += cents(item.price) * BigInt(item.quantity);
    }
    if (total > 999_999_999_999n) {
      throw new ApiError(422, 'Your order total is too large.', 'ORDER_TOTAL_LIMIT');
    }

    const { rows: [{ id: orderId }] } = await client.query<{ id: number }>(
      `INSERT INTO orders (user_id, total, status, delivery_address, payment_method, created_at)
       VALUES ($1, $2, 'Pending', $3, $4, now()) RETURNING id`,
      [userId, decimal(total), customer.address, paymentMethod],
    );
    await client.query(
      `INSERT INTO order_items (order_id, product_id, name, quantity, unit_price)
       SELECT $2, p.id, p.title, c.quantity, p.price
       FROM cart_items c JOIN products p ON p.id = c.product_id
       WHERE c.user_id = $1 ORDER BY p.id`,
      [userId, orderId],
    );
    await client.query(
      `UPDATE products p SET stock = p.stock - c.quantity
       FROM cart_items c WHERE c.user_id = $1 AND p.id = c.product_id`,
      [userId],
    );
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
    const [order] = await readOrders(client, userId, orderId);
    return order;
  });
}

async function restoreStock(client: PoolClient, orderId: number): Promise<void> {
  await client.query(
    `SELECT id FROM products WHERE id IN (SELECT product_id FROM order_items WHERE order_id = $1)
     ORDER BY id FOR NO KEY UPDATE`,
    [orderId],
  );
  try {
    await client.query(
      `UPDATE products p SET stock = COALESCE(p.stock, 0) + restored.quantity
       FROM (SELECT product_id, SUM(quantity) AS quantity
             FROM order_items WHERE order_id = $1 GROUP BY product_id) restored
       WHERE p.id = restored.product_id`,
      [orderId],
    );
  } catch (error) {
    if (errorCode(error) === '22003') {
      throw new ApiError(409, 'Reduce the product stock before cancelling this order.', 'STOCK_LIMIT');
    }
    throw error;
  }
}

async function changeStatus(orderId: number, status: Status, userId: number | null) {
  return transaction(async (client) => {
    const { rows: [current] } = await client.query<{ status: Status }>(
      `SELECT status FROM orders WHERE id = $1 AND ($2::int IS NULL OR user_id = $2)
       FOR NO KEY UPDATE`,
      [orderId, userId],
    );
    if (!current) throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
    const repeatedAdminUpdate = userId === null && current.status === status;
    if (!repeatedAdminUpdate) {
      const allowed = userId === null
        ? adminTransitions[current.status]?.includes(status) : current.status === 'Pending';
      if (!allowed) throw new ApiError(409, 'That order status change is not allowed.', 'INVALID_TRANSITION');
      if (status === 'Cancelled') await restoreStock(client, orderId);
      await client.query('UPDATE orders SET status = $2 WHERE id = $1', [orderId, status]);
    }
    const [order] = await readOrders(client, userId, orderId);
    return order;
  });
}

export const orderRoutes = Router();
orderRoutes.use(authenticate, authorize('customer'));

orderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), res.locals.session.user.id));
});

orderRoutes.post('/', async (req, res) => {
  if (bodyObject(req.body).paymentMethod !== paymentMethod) {
    throw new ApiError(422, 'Choose Cash on Delivery.', 'INVALID_PAYMENT_METHOD');
  }
  res.status(201).json(await checkout(res.locals.session.user.id));
});

orderRoutes.post('/:id/cancel', async (req, res) => {
  res.json(await changeStatus(id(req.params.id), 'Cancelled', res.locals.session.user.id));
});

export const adminOrderRoutes = Router();
adminOrderRoutes.use(authenticate, authorize('admin'));

adminOrderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), null));
});

adminOrderRoutes.patch('/:id/status', async (req, res) => {
  const value = bodyObject(req.body).status;
  const status = statuses.find((option) => option === value);
  if (!status) throw new ApiError(422, 'Choose a valid order status.', 'INVALID_STATUS');
  res.json(await changeStatus(id(req.params.id), status, null));
});

