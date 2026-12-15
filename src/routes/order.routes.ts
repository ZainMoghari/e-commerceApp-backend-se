import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { database, transaction } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { confirmOrder, prepareCheckout, restoreStock } from '../services/checkout.service';
import { attemptId, checkAttempt, startCardCheckout } from '../services/payment-attempt.service';
import { processRefund, reconcileRefund } from '../services/refund.service';
import { withLockedCart } from '../utils/cart';
import { paymentMethods, type PaymentMethod } from '../utils/invoice';
import { bodyObject, id, phoneNumber, requiredText } from '../utils/validation';

const adminTransitions: Record<string, string[]> = {
  Pending: ['Processing', 'Cancelled'],
  Processing: ['Ready for Delivery', 'Cancelled'],
  'Ready for Delivery': ['Cancelled'],
};
const deliveryTransitions: Record<string, string> = {
  'Ready for Delivery': 'Picked Up',
  'Picked Up': 'Out for Delivery',
  'Out for Delivery': 'Completed',
};

interface OrderRow {
  id: number;
  orderNumber: number;
  status: string;
  payment_method: PaymentMethod;
  payment_status: string;
}

function customerCanCancel(order: Pick<OrderRow, 'status'>) {
  return order.status === 'Pending' || order.status === 'Processing';
}

async function readOrders(
  client: Pool | PoolClient,
  userId: number | null,
  orderId?: number,
  staffId: number | null = null,
) {
  const { rows } = await client.query<OrderRow>(
    `SELECT
       o.id, o.order_number AS "orderNumber",
       o.delivery_phone AS "deliveryPhone", o.delivery_notes AS "deliveryNotes",
       CASE WHEN $3::integer IS NOT NULL THEN '' ELSE u.email END AS email,
       u.name AS recipient,
       o.total,
       o.status,
       o.payment_method,
       o.payment_status,
       o.currency,
       o.delivery_address AS "deliveryAddress",
       o.delivery_staff_id AS "deliveryStaffId",
       staff.name AS "deliveryStaffName",
       o.created_at AS "createdAt",
       o.tracking,
       COALESCE(o.refund_status, CASE WHEN o.refund_review_required OR
         (o.status = 'Cancelled' AND o.payment_method = 'Credit Card' AND o.payment_status = 'Paid')
         THEN 'Manual review required' END) AS "refundStatus",
       CASE WHEN o.subtotal IS NOT NULL THEN json_build_object(
         'subtotal', o.subtotal::text, 'deliveryFee', o.delivery_fee::text, 'taxRateBps', o.tax_rate_bps,
         'taxAmount', o.tax_amount::text, 'total', o.total::text) END AS invoice,
       COALESCE(
         json_agg(
           json_build_object(
             'name', i.name,
             'quantity', i.quantity,
             'productId', i.product_id,
             'variantId', COALESCE(i.variant_id_snapshot, i.variant_id)::text,
             'image', i.image_snapshot,
             'options', i.variant_snapshot
           )
           ORDER BY i.id
         ) FILTER (WHERE i.id IS NOT NULL),
         '[]'::json
       ) AS items
     FROM orders o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN users staff ON staff.id = o.delivery_staff_id
     LEFT JOIN order_items i ON i.order_id = o.id
     WHERE ($1::int IS NULL OR o.user_id = $1)
       AND ($2::int IS NULL OR o.id = $2)
       AND ($3::integer IS NULL OR o.delivery_staff_id = $3)
       AND o.order_number IS NOT NULL
       AND ($3::integer IS NULL OR o.status IN ('Ready for Delivery', 'Picked Up', 'Out for Delivery', 'Completed'))
     GROUP BY o.id, u.id, staff.id
     ORDER BY CASE WHEN $1::int IS NOT NULL THEN o.order_number END DESC NULLS LAST,
       o.created_at DESC NULLS LAST, o.id DESC`,
    [userId, orderId ?? null, staffId],
  );

  return rows.map((order) => ({
    ...order,
    canCancel: userId !== null && customerCanCancel(order),
  }));
}

async function requireOrder(userId: number | null, orderId: number, staffId: number | null = null) {
  const [order] = await readOrders(database(), userId, orderId, staffId);
  if (!order) throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
  return order;
}

type Actor = { id: number; role: 'admin' | 'delivery' | 'customer'; name: string };

async function changeStatus(orderId: number, status: string, actor: Actor) {
  const userId = actor.role === 'customer' ? actor.id : null;
  const staffId = actor.role === 'delivery' ? actor.id : null;
  const shouldRefund = await transaction(async (client) => {
    const { rows: [current] } = await client.query<OrderRow>(
      `SELECT status, payment_method, payment_status FROM orders
       WHERE id = $1 AND order_number IS NOT NULL
         AND ($2::int IS NULL OR user_id = $2)
         AND ($3::int IS NULL OR (delivery_staff_id = $3
           AND status IN ('Ready for Delivery', 'Picked Up', 'Out for Delivery', 'Completed')))
       FOR NO KEY UPDATE`, [orderId, userId, staffId],
    );
    if (!current) throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
    if (staffId !== null) {
      const active = await client.query(
        "SELECT 1 FROM users WHERE id = $1 AND role = 'delivery' AND staff_active FOR SHARE", [staffId],
      );
      if (!active.rowCount) throw new ApiError(403, 'Your delivery account is inactive.', 'FORBIDDEN');
    }
    if (current.status === status && (actor.role === 'admin' || status === 'Cancelled')) {
      return status === 'Cancelled' && current.payment_method === 'Credit Card';
    }

    const allowed = actor.role === 'delivery'
      ? deliveryTransitions[current.status] === status
      : actor.role === 'admin'
      ? adminTransitions[current.status]?.includes(status)
      : customerCanCancel(current) && status === 'Cancelled';
    if (!allowed) throw new ApiError(409, 'That order status change is not allowed.', 'INVALID_TRANSITION');

    const cancel = status === 'Cancelled';
    if (cancel) await restoreStock(client, orderId);
    const refund = cancel && current.payment_method === 'Credit Card' && current.payment_status === 'Paid';
    await client.query(
      `UPDATE orders SET status = $2::text, refund_status = CASE WHEN $3 THEN 'Pending' ELSE refund_status END,
         payment_status = CASE WHEN $2::text = 'Completed' AND payment_method = 'Cash on Delivery' THEN 'Paid' ELSE payment_status END,
         tracking = tracking || jsonb_build_array(jsonb_build_object('status', $2::text, 'at', now(),
           'actorId', $4::int, 'actorRole', $5::text, 'actorName', $6::text))
       WHERE id = $1`, [orderId, status, refund, actor.id, actor.role, actor.name],
    );
    return refund;
  });
  if (shouldRefund) await processRefund('orders', orderId);
  return requireOrder(userId, orderId, staffId);
}

export const orderRoutes = Router();
export const adminOrderRoutes = Router();
export const deliveryOrderRoutes = Router();

orderRoutes.use(authenticate, authorize('customer'));
adminOrderRoutes.use(authenticate, authorize('admin'));
deliveryOrderRoutes.use(authenticate, authorize('delivery'));

orderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), res.locals.session.user.id));
});

orderRoutes.get('/payment-attempts/:id', async (req, res) => {
  res.json(await checkAttempt(attemptId(req.params.id), res.locals.session.user.id));
});

orderRoutes.post('/payment-attempts/:id/cancel', async (req, res) => {
  res.json(await checkAttempt(attemptId(req.params.id), res.locals.session.user.id, true));
});

orderRoutes.get('/:id/payment-status', async (req, res) => {
  const order = await requireOrder(res.locals.session.user.id, id(req.params.id));
  res.json({ orderId: order.id, orderNumber: order.orderNumber, paymentMethod: order.payment_method,
    paymentStatus: order.payment_status, providerState: null });
});

orderRoutes.get('/:id', async (req, res) => {
  res.json(await requireOrder(res.locals.session.user.id, id(req.params.id)));
});

orderRoutes.post('/', async (req, res) => {
  const body = bodyObject(req.body);
  const method = paymentMethods.find((option) => option === body.paymentMethod);
  if (!method) throw new ApiError(422, 'Choose a valid payment method.', 'INVALID_PAYMENT_METHOD');

  const expectedTotal = body.expectedTotal;
  if (expectedTotal !== undefined &&
      (typeof expectedTotal !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(expectedTotal))) {
    throw new ApiError(422, 'The quoted total is invalid.', 'INVALID_TOTAL');
  }
  const customer = res.locals.session.user;
  const notes = body.deliveryNotes == null || body.deliveryNotes === '' ? null
    : requiredText(body.deliveryNotes, 'delivery notes', 500);
  const phone = body.deliveryPhone === undefined ? customer.phone ?? null : phoneNumber(body.deliveryPhone);
  if (!customer.address?.trim()) {
    throw new ApiError(422, 'Save a delivery address before placing an order.', 'ADDRESS_REQUIRED');
  }
  const contact = { address: customer.address, phone, notes };

  if (method === 'Credit Card') {
    const attempt = await startCardCheckout(customer.id, contact, expectedTotal);
    res.status(attempt.orderId ? 200 : 201).json(attempt);
    return;
  }

  const order = await withLockedCart(customer.id, async (client, lockedCustomer) => {
    const activePayment = await client.query(
      `SELECT 1 FROM payment_attempts WHERE user_id = $1 AND NOT provider_terminal
       AND status IN ('Creating', 'Pending') AND expires_at > now()`, [customer.id],
    );
    if (activePayment.rowCount) {
      throw new ApiError(409, 'Close the active card payment before paying cash on delivery.', 'PAYMENT_STILL_OPEN');
    }
    const { items, quote } = await prepareCheckout(client, customer.id, method, expectedTotal);
    const orderId = await confirmOrder(client, customer.id, method,
      { ...contact, address: lockedCustomer.address ?? contact.address }, items, quote);
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [customer.id]);
    return (await readOrders(client, customer.id, orderId))[0];
  });
  res.status(201).json(order);
});

orderRoutes.post('/:id/cancel', async (req, res) => {
  res.json(await changeStatus(id(req.params.id), 'Cancelled', res.locals.session.user as Actor));
});

deliveryOrderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), null, undefined, res.locals.session.user.id));
});
deliveryOrderRoutes.get('/:id', async (req, res) => {
  res.json(await requireOrder(null, id(req.params.id), res.locals.session.user.id));
});
deliveryOrderRoutes.patch('/:id/status', async (req, res) => {
  const status = bodyObject(req.body).status;
  if (typeof status !== 'string' || !Object.values(deliveryTransitions).includes(status)) {
    throw new ApiError(422, 'Choose a valid delivery stage.', 'INVALID_STATUS');
  }
  res.json(await changeStatus(id(req.params.id), status, res.locals.session.user as Actor));
});

adminOrderRoutes.get('/', async (_req, res) => {
  res.json(await readOrders(database(), null));
});
adminOrderRoutes.get('/payment-refunds', async (_req, res) => {
  const { rows } = await database().query(
    `SELECT 'attempt' AS kind, id::text, total, status, refund_status AS "refundStatus", created_at AS "createdAt"
     FROM payment_attempts WHERE refund_status IS NOT NULL
     UNION ALL
     SELECT 'legacy', id::text, total, status, COALESCE(refund_status, 'Manual review required'), created_at
     FROM orders WHERE order_number IS NULL AND (refund_status IS NOT NULL OR refund_review_required)
     ORDER BY "createdAt" DESC NULLS LAST`,
  );
  res.json(rows);
});
adminOrderRoutes.post('/payment-refunds/:kind/:id/reconcile', async (req, res) => {
  const { kind } = req.params;
  if (kind !== 'attempt' && kind !== 'legacy' && kind !== 'order') {
    throw new ApiError(400, 'Enter a valid payment type.', 'INVALID_ID');
  }
  const state = await reconcileRefund(kind === 'attempt' ? 'payment_attempts' : 'orders',
    kind === 'attempt' ? attemptId(req.params.id) : id(req.params.id));
  if (!state) throw new ApiError(404, 'Refund not found.', 'REFUND_NOT_FOUND');
  res.json({ refundStatus: state });
});
adminOrderRoutes.get('/:id', async (req, res) => {
  res.json(await requireOrder(null, id(req.params.id)));
});
adminOrderRoutes.put('/:id/delivery', async (req, res) => {
  const orderId = id(req.params.id);
  const assignee = bodyObject(req.body).staffId;
  const staffId = assignee === null ? null : id(assignee);
  const actor = res.locals.session.user;
  const order = await transaction(async (client) => {
    const { rows: [current] } = await client.query<{ status: string; delivery_staff_id: number | null }>(
      'SELECT status, delivery_staff_id FROM orders WHERE id = $1 AND order_number IS NOT NULL FOR NO KEY UPDATE', [orderId],
    );
    if (!current) throw new ApiError(404, 'Order not found.', 'ORDER_NOT_FOUND');
    const canUnassign = !['Picked Up', 'Out for Delivery'].includes(current.status);
    if (['Completed', 'Cancelled'].includes(current.status) || (!canUnassign && staffId === null)) {
      throw new ApiError(409, 'This delivery assignment cannot be changed.', 'INVALID_TRANSITION');
    }
    let name: string | null = null;
    if (staffId !== null) {
      const { rows: [staff] } = await client.query<{ name: string }>(
        "SELECT name FROM users WHERE id = $1 AND role = 'delivery' AND staff_active FOR SHARE", [staffId],
      );
      if (!staff) throw new ApiError(422, 'Choose an active delivery staff account.', 'INVALID_STAFF');
      name = staff.name;
    }
    if (current.delivery_staff_id !== staffId) {
      await client.query(
        `UPDATE orders SET delivery_staff_id = $2, tracking = tracking || jsonb_build_array(
           jsonb_build_object('status', CASE WHEN $2::int IS NULL THEN 'Delivery Unassigned' ELSE 'Delivery Assigned' END,
             'at', now(), 'actorId', $3::int, 'actorRole', 'admin', 'actorName', $4::text,
             'staffId', $2::int, 'staffName', $5::text)) WHERE id = $1`,
        [orderId, staffId, actor.id, actor.name, name],
      );
    }
    return (await readOrders(client, null, orderId))[0];
  });
  res.json(order);
});

adminOrderRoutes.patch('/:id/status', async (req, res) => {
  const status = bodyObject(req.body).status;
  if (typeof status !== 'string' || !['Pending', 'Processing', 'Ready for Delivery', 'Cancelled'].includes(status)) {
    throw new ApiError(422, 'Choose a valid order preparation status.', 'INVALID_STATUS');
  }
  res.json(await changeStatus(id(req.params.id), status, res.locals.session.user as Actor));
});
