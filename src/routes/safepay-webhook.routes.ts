import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { database } from '../config/db';
import { ApiError } from '../middleware/error.middleware';
import { attemptId, applyAttemptPayment } from '../services/payment-attempt.service';
import { processRefund } from '../services/refund.service';
import { cents } from '../utils/money';
import { bodyObject, id } from '../utils/validation';

export const safepayWebhookRoutes = Router();

safepayWebhookRoutes.post('/', express.raw({ type: 'application/json', limit: '32kb' }), async (req, res) => {
  const secret = process.env.SAFEPAY_WEBHOOK_SECRET;
  const apiKey = process.env.SAFEPAY_API_KEY;
  const signature = req.get('X-SFPY-SIGNATURE');
  if (!secret || !apiKey) throw new ApiError(500, 'Safepay webhook is not configured.', 'WEBHOOK_NOT_CONFIGURED');
  if (!Buffer.isBuffer(req.body) || !signature) {
    throw new ApiError(400, 'Invalid webhook request.', 'INVALID_WEBHOOK');
  }
  const expected = createHmac('sha512', secret).update(req.body).digest();
  if (!/^[a-fA-F0-9]{128}$/.test(signature) || !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw new ApiError(401, 'Invalid webhook signature.', 'INVALID_WEBHOOK_SIGNATURE');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    throw new ApiError(400, 'Invalid webhook JSON.', 'INVALID_WEBHOOK_JSON');
  }
  const event = bodyObject(payload);
  if (typeof event.token !== 'string' || !event.token || event.token.length > 255 ||
      typeof event.type !== 'string' || !event.type || event.merchant_api_key !== apiKey) {
    throw new ApiError(400, 'Invalid Safepay event.', 'INVALID_WEBHOOK_EVENT');
  }
  const { token, type } = event;
  const handled = ['payment.succeeded', 'payment.failed', 'payment.refunded'];
  if (!handled.includes(type)) {
    res.json({ received: true, processed: false });
    return;
  }
  const recorded = await database().query('SELECT 1 FROM safepay_webhook_events WHERE event_token = $1', [token]);
  if (recorded.rowCount) {
    res.json({ received: true, duplicate: true });
    return;
  }

  const data = bodyObject(event.data);
  const { tracker, state, currency } = data;
  if (typeof tracker !== 'string' || !tracker || tracker.length > 255) {
    throw new ApiError(400, 'Invalid payment tracker.', 'INVALID_PAYMENT_DATA');
  }

  if (type === 'payment.failed') {
    // Safepay failure events can omit both order metadata and purchase totals.
    const { rows: [attempt] } = await database().query<{ id: string; total: string }>(
      'SELECT id, total FROM payment_attempts WHERE tracker = $1', [tracker],
    );
    if (attempt) await applyAttemptPayment(attempt.id, tracker, Number(cents(attempt.total)), 'PKR', 'Failed');
  } else if (type === 'payment.refunded') {
    if (state === 'TRACKER_REFUNDED' && currency === 'PKR') {
      await database().query(
        "UPDATE payment_attempts SET refund_status = 'Refunded' WHERE tracker = $1 AND refund_status IS NOT NULL",
        [tracker],
      );
      await database().query(
        `UPDATE orders SET refund_status = 'Refunded'
         WHERE payment_reference = $1 AND status = 'Cancelled' AND payment_method = 'Credit Card'`, [tracker],
      );
    }
  } else {
    const reference = bodyObject(data.metadata).order_id;
    const amount = data.amount;
    if (typeof reference !== 'string' || typeof amount !== 'number' || !Number.isSafeInteger(amount) ||
        amount <= 0 || currency !== 'PKR' || state !== 'TRACKER_ENDED') {
      throw new ApiError(400, 'Invalid payment data.', 'INVALID_PAYMENT_DATA');
    }

    if (reference.startsWith('checkout_')) {
      const chargedAt = data.charged_at as { seconds?: number } | undefined;
      const seconds = chargedAt?.seconds;
      const capture = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
        ? new Date(seconds * 1000) : undefined;
      await applyAttemptPayment(attemptId(reference.slice('checkout_'.length)), tracker, amount, currency,
        'Paid', false, false, capture);
    } else {
      await refundLegacyCapture(id(reference), tracker, amount);
    }
  }

  // Payment state and refund claims are row-idempotent even if concurrently delivered events
  // reach this insert together or a delivery is retried between the state change and insert.
  await database().query(
    `INSERT INTO safepay_webhook_events (event_token, event_type) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [token, type],
  );
  res.json({ received: true, processed: true });
});

async function refundLegacyCapture(orderId: number, tracker: string, amount: number) {
  const { rows: [order] } = await database().query<{ total: string; status: string; currency: string }>(
    `SELECT total, status, currency FROM orders
     WHERE id = $1 AND payment_reference = $2 AND payment_method = 'Credit Card'`, [orderId, tracker],
  );
  if (!order || order.currency !== 'PKR' || Number(cents(order.total)) !== amount) {
    throw new ApiError(409, 'Payment does not match the order.', 'PAYMENT_AMOUNT_MISMATCH');
  }
  if (order.status === 'Cancelled') {
    await database().query(
      "UPDATE orders SET refund_status = 'Pending' WHERE id = $1 AND status = 'Cancelled' AND refund_status IS NULL",
      [orderId],
    );
    await processRefund('orders', orderId);
  }
}
