
import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';

import { database, transaction } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError, errorCode } from '../middleware/error.middleware';
import {
  createSafepayCheckout,
  fetchSafepayPayment,
} from '../services/safepay.service';
import { outOfStock, withLockedCart } from '../utils/cart';
import { cents, decimal } from '../utils/money';
import { bodyObject, id } from '../utils/validation';

const statuses = ['Pending', 'Processing', 'Completed', 'Cancelled'] as const;
type Status = (typeof statuses)[number];

const paymentMethods = ['Cash on Delivery', 'Credit Card'] as const;
type PaymentMethod = (typeof paymentMethods)[number];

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
  payment_method: PaymentMethod;
  payment_status: string;
  currency: string;
}

interface SnapshotAttribute {
  name: string;
  value: string;
}

interface CheckoutItem {
  product_id: number;
  variant_id: number;
  title: string;
  price: string;
  stock: number;
  quantity: number;
  variant_snapshot: SnapshotAttribute[];
  selected_attributes: Record<string, string>;
}

async function readOrders(
  client: Pool | PoolClient,
  userId: number | null,
  orderId?: number,
  includeUnpaidCard = false,
) {
  const { rows } = await client.query<OrderRow>(
    `SELECT
       o.id,
       u.email,
       o.total,
       o.status,
       o.payment_method,
       o.payment_status,
       o.currency,
       COALESCE(
         json_agg(
           json_build_object(
             'name', i.name,
             'quantity', i.quantity
           )
           ORDER BY i.id
         ) FILTER (WHERE i.id IS NOT NULL),
         '[]'::json
       ) AS items
     FROM orders o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN order_items i ON i.order_id = o.id
     WHERE ($1::int IS NULL OR o.user_id = $1)
       AND ($2::int IS NULL OR o.id = $2)
       AND (
         $1::int IS NULL
         OR $3::boolean = TRUE
         OR o.payment_method <> 'Credit Card'
         OR o.payment_status = 'Paid'
       )
     GROUP BY o.id, u.email
     ORDER BY o.created_at DESC NULLS LAST, o.id DESC`,
    [userId, orderId ?? null, includeUnpaidCard],
  );

  return rows.map((order) => ({
    ...order,
    canCancel:
      userId !== null &&
      order.status === 'Pending' &&
      (
        order.payment_method === 'Cash on Delivery' ||
        (
          order.payment_method === 'Credit Card' &&
          order.payment_status === 'Pending'
        )
      ),
  }));
}

function buildVariantSnapshot(
  stockAttributes: SnapshotAttribute[] | null,
  selectedAttributes: Record<string, string> | null,
): SnapshotAttribute[] {
  const snapshot: SnapshotAttribute[] = [
    ...(stockAttributes ?? []),
  ];

  for (const [name, value] of Object.entries(selectedAttributes ?? {})) {
    snapshot.push({
      name,
      value,
    });
  }

  return snapshot;
}

async function checkout(
  userId: number,
  selectedPaymentMethod: PaymentMethod,
) {
  return withLockedCart(userId, async (client, customer) => {
    // Lock selected variants and read their current prices and stock.
    const { rows: items } = await client.query<CheckoutItem>(
      `SELECT
         p.id AS product_id,
         pv.id AS variant_id,
         p.title,
         pv.price,
         CASE WHEN pv.is_active THEN pv.stock ELSE 0 END AS stock,
         c.quantity,
         COALESCE((
           SELECT json_agg(
             json_build_object(
               'name', pa.name,
               'value', COALESCE(ao.value, vav.custom_value)
             )
             ORDER BY pa.id
           )
           FROM variant_attribute_values vav
           JOIN product_attributes pa
             ON pa.id = vav.attribute_id
           LEFT JOIN attribute_options ao
             ON ao.id = vav.option_id
           WHERE vav.variant_id = pv.id
         ), '[]'::json)::jsonb ||
           CASE WHEN pv.name IS NULL THEN '[]'::jsonb
             ELSE jsonb_build_array(jsonb_build_object('name', 'Option', 'value', pv.name))
           END AS variant_snapshot,
         COALESCE(c.selected_attributes, '{}'::jsonb)
           AS selected_attributes
       FROM cart_items c
       JOIN products p
         ON p.id = c.product_id
       JOIN product_variants pv
         ON pv.id = c.variant_id
        AND pv.product_id = c.product_id
       WHERE c.user_id = $1
       ORDER BY pv.id
       FOR UPDATE OF pv`,
      [userId],
    );

    if (!items.length) {
      throw new ApiError(409, 'Your cart is empty.', 'EMPTY_CART');
    }

    if (!customer.address?.trim()) {
      throw new ApiError(
        422,
        'Save a delivery address before placing an order.',
        'ADDRESS_REQUIRED',
      );
    }

    // Lock products in a consistent order before synchronizing legacy stock.
    const productIds = [...new Set(items.map((item) => item.product_id))];

    await client.query(
      `SELECT id
       FROM products
       WHERE id = ANY($1::int[])
       ORDER BY id
       FOR NO KEY UPDATE`,
      [productIds],
    );

    let total = 0n;

    for (const item of items) {
      if (
        item.quantity < 1 ||
        item.stock < 0 ||
        item.quantity > item.stock
      ) {
        throw outOfStock();
      }

      total += cents(item.price) * BigInt(item.quantity);
    }

    if (total > 999_999_999_999n) {
      throw new ApiError(
        422,
        'Your order total is too large.',
        'ORDER_TOTAL_LIMIT',
      );
    }

    const {
      rows: [{ id: orderId }],
    } = await client.query<{ id: number }>(
      `INSERT INTO orders
        (user_id, total, status, delivery_address, payment_method, created_at)
       VALUES ($1, $2, 'Pending', $3, $4, now())
       RETURNING id`,
      [userId, decimal(total), customer.address, selectedPaymentMethod],
    );

    // Store a permanent snapshot of all purchased attributes.
    for (const item of items) {
      const snapshot = buildVariantSnapshot(
        item.variant_snapshot,
        item.selected_attributes,
      );

      await client.query(
        `INSERT INTO order_items
          (
            order_id,
            product_id,
            variant_id,
            name,
            quantity,
            unit_price,
            variant_snapshot
          )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          orderId,
          item.product_id,
          item.variant_id,
          item.title,
          item.quantity,
          item.price,
          JSON.stringify(snapshot),
        ],
      );
    }

    // Deduct inventory from the exact purchased variants.
    for (const item of items) {
      const result = await client.query(
        `UPDATE product_variants
         SET stock = stock - $2
         WHERE id = $1
           AND stock >= $2`,
        [item.variant_id, item.quantity],
      );

      if (result.rowCount !== 1) {
        throw outOfStock();
      }
    }

    // Keep products.stock synchronized for older Flutter screens and APIs.
    await client.query(
      `UPDATE products p
       SET stock = (
         SELECT COALESCE(SUM(pv.stock), 0)
         FROM product_variants pv
         WHERE pv.product_id = p.id AND pv.is_active
       )
       WHERE p.id = ANY($1::int[])`,
      [productIds],
    );

    // COD clears the cart immediately.
    // Online payment retains it until Safepay confirms payment.
    if (selectedPaymentMethod === 'Cash on Delivery') {
      await client.query(
        'DELETE FROM cart_items WHERE user_id = $1',
        [userId],
      );
    }

    const [order] = await readOrders(
      client,
      userId,
      orderId,
      true,
    );

    return order;
  });
}

async function restoreStock(
  client: PoolClient,
  orderId: number,
): Promise<void> {
  try {
    // Resolve legacy order items without variant_id to their default variant.
    const { rows: targets } = await client.query<{ variant_id: number }>(
      `SELECT DISTINCT
         COALESCE(oi.variant_id, default_variant.id) AS variant_id
       FROM order_items oi
       LEFT JOIN LATERAL (
         SELECT pv.id
         FROM product_variants pv
         WHERE pv.product_id = oi.product_id
           AND pv.is_default = true
         LIMIT 1
       ) default_variant ON oi.variant_id IS NULL
       WHERE oi.order_id = $1
         AND oi.product_id IS NOT NULL
         AND COALESCE(oi.variant_id, default_variant.id) IS NOT NULL`,
      [orderId],
    );

    const variantIds = targets.map((row) => row.variant_id);

    if (variantIds.length === 0) return;

    // Lock variants in a consistent order.
    await client.query(
      `SELECT id
       FROM product_variants
       WHERE id = ANY($1::bigint[])
       ORDER BY id
       FOR UPDATE`,
      [variantIds],
    );

    // Restore each order item's quantity to its original variant.
    await client.query(
      `WITH restored AS (
         SELECT
           COALESCE(oi.variant_id, default_variant.id) AS variant_id,
           SUM(oi.quantity)::bigint AS quantity
         FROM order_items oi
         LEFT JOIN LATERAL (
           SELECT pv.id
           FROM product_variants pv
           WHERE pv.product_id = oi.product_id
             AND pv.is_default = true
           LIMIT 1
         ) default_variant ON oi.variant_id IS NULL
         WHERE oi.order_id = $1
           AND oi.product_id IS NOT NULL
           AND COALESCE(oi.variant_id, default_variant.id) IS NOT NULL
         GROUP BY COALESCE(oi.variant_id, default_variant.id)
       )
       UPDATE product_variants pv
       SET stock = pv.stock + restored.quantity
       FROM restored
       WHERE pv.id = restored.variant_id`,
      [orderId],
    );

    const { rows: products } = await client.query<{ product_id: number }>(
      `SELECT DISTINCT product_id
       FROM order_items
       WHERE order_id = $1
         AND product_id IS NOT NULL`,
      [orderId],
    );

    const productIds = products.map((row) => row.product_id);

    if (productIds.length === 0) return;

    // Synchronize the old product stock field.
    await client.query(
      `UPDATE products p
       SET stock = (
         SELECT COALESCE(SUM(pv.stock), 0)
         FROM product_variants pv
         WHERE pv.product_id = p.id AND pv.is_active
       )
       WHERE p.id = ANY($1::int[])`,
      [productIds],
    );
  } catch (error) {
    if (errorCode(error) === '22003') {
      throw new ApiError(
        409,
        'Reduce the product stock before cancelling this order.',
        'STOCK_LIMIT',
      );
    }

    throw error;
  }
}

async function failOnlineOrder(orderId: number): Promise<void> {
  await transaction(async (client) => {
    const { rows: [current] } = await client.query<{
      status: Status;
      payment_status: string;
      payment_method: PaymentMethod;
    }>(
      `SELECT status, payment_status, payment_method
       FROM orders
       WHERE id = $1
       FOR NO KEY UPDATE`,
      [orderId],
    );

    if (
      !current ||
      current.status !== 'Pending' ||
      current.payment_status !== 'Pending' ||
      current.payment_method !== 'Credit Card'
    ) {
      return;
    }

    await restoreStock(client, orderId);

    await client.query(
      `UPDATE orders
       SET status = 'Cancelled',
           payment_status = 'Failed'
       WHERE id = $1`,
      [orderId],
    );
  });
}

async function changeStatus(
  orderId: number,
  status: Status,
  userId: number | null,
) {
  return transaction(async (client) => {
    const { rows: [current] } = await client.query<{
      status: Status;
      payment_method: PaymentMethod;
      payment_status: string;
    }>(
      `SELECT status, payment_method, payment_status
       FROM orders
       WHERE id = $1
         AND ($2::int IS NULL OR user_id = $2)
       FOR NO KEY UPDATE`,
      [orderId, userId],
    );

    if (!current) {
      throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
    }

    const repeatedAdminUpdate =
      userId === null && current.status === status;

    if (!repeatedAdminUpdate) {
      const allowed =
        userId === null
          ? adminTransitions[current.status]?.includes(status)
          : current.status === 'Pending' && status === 'Cancelled';

      if (!allowed) {
        throw new ApiError(
          409,
          'That order status change is not allowed.',
          'INVALID_TRANSITION',
        );
      }

      const customerCancellingUnpaidCard =
        userId !== null &&
        status === 'Cancelled' &&
        current.status === 'Pending' &&
        current.payment_method === 'Credit Card' &&
        current.payment_status === 'Pending';

      if (
        current.payment_method === 'Credit Card' &&
        current.payment_status !== 'Paid' &&
        !customerCancellingUnpaidCard
      ) {
        throw new ApiError(
          409,
          'This order must be paid before its status can be changed.',
          'PAYMENT_NOT_COMPLETED',
        );
      }

      if (status === 'Cancelled') {
        await restoreStock(client, orderId);
      }

      await client.query(
        `UPDATE orders
         SET status = $2::text,
             payment_status = CASE
               WHEN payment_method = 'Credit Card'
                 AND payment_status = 'Pending'
                 AND $2::text = 'Cancelled'
               THEN 'Failed'
               ELSE payment_status
             END
         WHERE id = $1`,
        [orderId, status],
      );
    }

    const [order] = await readOrders(
      client,
      userId,
      orderId,
      true,
    );

    return order;
  });
}

export const orderRoutes = Router();

orderRoutes.use(authenticate, authorize('customer'));

orderRoutes.get('/', async (_req, res) => {
  res.json(
    await readOrders(database(), res.locals.session.user.id),
  );
});

orderRoutes.get('/:id/payment-status', async (req, res) => {
  const orderId = id(req.params.id);
  const userId = res.locals.session.user.id;

  const { rows: [order] } = await database().query<{
    id: number;
    total: string;
    currency: string;
    payment_method: PaymentMethod;
    payment_status: string;
    payment_reference: string | null;
  }>(
    `SELECT
       id,
       total,
       currency,
       payment_method,
       payment_status,
       payment_reference
     FROM orders
     WHERE id = $1 AND user_id = $2`,
    [orderId, userId],
  );

  if (!order) {
    throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
  }

  if (order.payment_method === 'Cash on Delivery') {
    res.json({
      orderId: order.id,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status,
      providerState: null,
    });
    return;
  }

  if (!order.payment_reference) {
    res.json({
      orderId: order.id,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status,
      providerState: null,
    });
    return;
  }

  let payment: any;

  try {
    payment = await fetchSafepayPayment(order.payment_reference);
  } catch {
    throw new ApiError(
      502,
      'Could not retrieve payment status from Safepay.',
      'PAYMENT_STATUS_UNAVAILABLE',
    );
  }

  const tracker = payment?.tracker ?? payment;

  if (
    !tracker ||
    tracker.token !== order.payment_reference ||
    typeof tracker.state !== 'string'
  ) {
    throw new ApiError(
      502,
      'Safepay returned an invalid payment response.',
      'INVALID_PAYMENT_RESPONSE',
    );
  }

  const providerOrderId = tracker.metadata?.order_id?.value;

  if (
    providerOrderId !== undefined &&
    String(providerOrderId) !== String(order.id)
  ) {
    throw new ApiError(
      409,
      'Payment order reference does not match.',
      'PAYMENT_ORDER_MISMATCH',
    );
  }

  const providerAmount = tracker.purchase_totals?.base_amount;

  if (
    !providerAmount ||
    providerAmount.currency !== order.currency ||
    Number(providerAmount.amount) !== Number(cents(order.total))
  ) {
    throw new ApiError(
      409,
      'Payment amount or currency does not match the order.',
      'PAYMENT_AMOUNT_MISMATCH',
    );
  }

  let paymentStatus = order.payment_status;

  if (
    tracker.state === 'TRACKER_CANCELLED' ||
    tracker.state === 'TRACKER_EXPIRED'
  ) {
    await failOnlineOrder(order.id);

    const { rows: [updatedOrder] } = await database().query<{
      payment_status: string;
    }>(
      `SELECT payment_status
       FROM orders
       WHERE id = $1 AND user_id = $2`,
      [order.id, userId],
    );

    paymentStatus =
      updatedOrder?.payment_status ?? order.payment_status;
  }

  res.json({
    orderId: order.id,
    paymentMethod: order.payment_method,
    paymentStatus,
    providerState: tracker.state,
    providerPaymentCompleted: tracker.state === 'TRACKER_ENDED',
  });
});

orderRoutes.post('/', async (req, res) => {
  const body = bodyObject(req.body);

  const selectedPaymentMethod = paymentMethods.find(
    (method) => method === body.paymentMethod,
  );

  if (!selectedPaymentMethod) {
    throw new ApiError(
      422,
      'Choose a valid payment method.',
      'INVALID_PAYMENT_METHOD',
    );
  }

  const userId = res.locals.session.user.id;

  if (selectedPaymentMethod === 'Cash on Delivery') {
    const order = await checkout(userId, selectedPaymentMethod);
    res.status(201).json(order);
    return;
  }

  const order = await checkout(userId, selectedPaymentMethod);
  const amountInPaisa = Number(cents(order.total));

  let payment: Awaited<ReturnType<typeof createSafepayCheckout>>;

  try {
    payment = await createSafepayCheckout({
      orderId: String(order.id),
      amountInPaisa,
    });
  } catch (error) {
    console.error('Safepay checkout creation failed:', error);
    await failOnlineOrder(order.id);

    throw new ApiError(
      502,
      'Could not start the online payment. Please try again.',
      'PAYMENT_SESSION_FAILED',
    );
  }

  try {
    const { rowCount } = await database().query(
      `UPDATE orders
       SET payment_reference = $2
       WHERE id = $1
         AND payment_status = 'Pending'
         AND payment_reference IS NULL`,
      [order.id, payment.trackerToken],
    );

    if (rowCount !== 1) {
      throw new Error('Could not save Safepay payment reference.');
    }
  } catch (error) {
    console.error(
      'Safepay session created but tracker reference could not be saved.',
      {
        orderId: order.id,
        trackerToken: payment.trackerToken,
        error,
      },
    );

    throw new ApiError(
      503,
      'Payment session needs reconciliation. Please contact support.',
      'PAYMENT_REFERENCE_SAVE_FAILED',
    );
  }

  res.status(201).json({
    ...order,
    checkoutUrl: payment.checkoutUrl,
  });
});

orderRoutes.post('/:id/cancel', async (req, res) => {
  res.json(
    await changeStatus(
      id(req.params.id),
      'Cancelled',
      res.locals.session.user.id,
    ),
  );
});

export const adminOrderRoutes = Router();

adminOrderRoutes.use(authenticate, authorize('admin'));

adminOrderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), null));
});

adminOrderRoutes.patch('/:id/status', async (req, res) => {
  const value = bodyObject(req.body).status;
  const status = statuses.find((option) => option === value);

  if (!status) {
    throw new ApiError(
      422,
      'Choose a valid order status.',
      'INVALID_STATUS',
    );
  }

  res.json(
    await changeStatus(id(req.params.id), status, null),
  );
});
