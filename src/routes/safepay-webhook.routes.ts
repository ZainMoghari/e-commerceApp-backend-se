
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { database } from '../config/db';

export const safepayWebhookRoutes = Router();

interface SafepayEvent {
  token?: string;
  merchant_api_key?: string;
  type?: string;
  data?: {
    tracker?: string;
    state?: string;
    amount?: number;
    currency?: string;
    metadata?: {
      order_id?: string;
    };
  };
}

interface WebhookOrder {
  id: number;
  user_id: number;
  total: string;
  currency: string;
  payment_reference: string | null;
  payment_status: string;
  payment_method: string;
  status: string;
}

safepayWebhookRoutes.post(
  '/',
  express.raw({ type: 'application/json', limit: '32kb' }),
  async (req, res) => {
    const webhookSecret = process.env.SAFEPAY_WEBHOOK_SECRET;
    const apiKey = process.env.SAFEPAY_API_KEY;
    const signature = req.get('X-SFPY-SIGNATURE');
    const rawBody = req.body;

    if (!webhookSecret || !apiKey) {
      return res.status(500).json({
        message: 'Safepay webhook is not configured.',
      });
    }

    if (!Buffer.isBuffer(rawBody) || !signature) {
      return res.status(400).json({
        message: 'Invalid webhook request.',
      });
    }

    // 1. Verify Safepay HMAC-SHA512 signature.
    const expectedSignature = createHmac('sha512', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!/^[a-fA-F0-9]{128}$/.test(signature)) {
      return res.status(401).json({
        message: 'Invalid webhook signature.',
      });
    }

    const expected = Buffer.from(expectedSignature, 'hex');
    const received = Buffer.from(signature, 'hex');

    if (
      expected.length !== received.length ||
      !timingSafeEqual(expected, received)
    ) {
      return res.status(401).json({
        message: 'Invalid webhook signature.',
      });
    }

    // 2. Parse event only after verifying its signature.
    let event: SafepayEvent;

    try {
      event = JSON.parse(rawBody.toString('utf8')) as SafepayEvent;
    } catch {
      return res.status(400).json({
        message: 'Invalid webhook JSON.',
      });
    }

    if (
      !event.token ||
      !event.type ||
      event.merchant_api_key !== apiKey
    ) {
      return res.status(400).json({
        message: 'Invalid Safepay event.',
      });
    }

    // Ignore events that do not represent successful payments.
    if (event.type !== 'payment.succeeded') {
      return res.status(200).json({
        received: true,
        processed: false,
      });
    }

    const payment = event.data;
    const orderId = payment?.metadata?.order_id;
    const tracker = payment?.tracker;
    const amount = payment?.amount;
    const currency = payment?.currency;

    if (
      !orderId ||
      !/^\d+$/.test(orderId) ||
      !tracker ||
      payment?.state !== 'TRACKER_ENDED' ||
      !Number.isSafeInteger(amount) ||
      (amount ?? 0) <= 0 ||
      currency !== 'PKR'
    ) {
      return res.status(400).json({
        message: 'Invalid payment data.',
      });
    }

    const client = await database().connect();

    try {
      await client.query('BEGIN');

      // 3. Store each webhook event only once.
      const inserted = await client.query(
        `INSERT INTO safepay_webhook_events
          (event_token, event_type)
         VALUES ($1, $2)
         ON CONFLICT (event_token) DO NOTHING
         RETURNING event_token`,
        [event.token, event.type],
      );

      if (inserted.rowCount === 0) {
        await client.query('COMMIT');

        return res.status(200).json({
          received: true,
          duplicate: true,
        });
      }

      // 4. Lock the order before changing its payment status.
      const orderResult = await client.query<WebhookOrder>(
        `SELECT
           id,
           user_id,
           total,
           currency,
           payment_reference,
           payment_status,
           payment_method,
           status
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId],
      );

      if (orderResult.rowCount !== 1) {
        await client.query('ROLLBACK');

        return res.status(400).json({
          message: 'Order not found.',
        });
      }

      const order = orderResult.rows[0];
      const expectedAmount = Math.round(Number(order.total) * 100);

      // 5. Verify tracker, amount, currency and payment method.
      if (
        order.payment_reference !== tracker ||
        String(order.currency).toUpperCase() !== currency ||
        !Number.isSafeInteger(expectedAmount) ||
        expectedAmount !== amount ||
        order.payment_method !== 'Credit Card'
      ) {
        await client.query('ROLLBACK');

        return res.status(400).json({
          message: 'Payment does not match the order.',
        });
      }

      // 6. Never mark a cancelled order as paid.
      // A successful payment received after cancellation requires
      // manual reconciliation/refund.
      if (
        order.status === 'Cancelled' ||
        order.payment_status === 'Failed'
      ) {
        await client.query('COMMIT');

        console.error(
          'IMPORTANT: Safepay payment succeeded for a cancelled order.',
          {
            orderId: order.id,
            paymentReference: order.payment_reference,
            eventToken: event.token,
            amount,
            currency,
          },
        );

        return res.status(200).json({
          received: true,
          paid: false,
          cancelledOrder: true,
          refundRequired: true,
          message: 'Payment requires manual refund reconciliation.',
        });
      }

      // 7. If this order was already paid, do not process its cart again.
      // This prevents a new webhook event for the same payment from
      // subtracting quantities that the customer added later.
      if (order.payment_status === 'Paid') {
        await client.query('COMMIT');

        return res.status(200).json({
          received: true,
          paid: true,
          alreadyPaid: true,
        });
      }

      // Do not change orders that are no longer awaiting payment.
      if (
        order.status !== 'Pending' ||
        order.payment_status !== 'Pending'
      ) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          message: 'This order is not awaiting payment.',
        });
      }

      // 8. Mark the order as paid.
      const updated = await client.query(
        `UPDATE orders
         SET payment_status = 'Paid'
         WHERE id = $1
           AND payment_method = 'Credit Card'
           AND payment_status = 'Pending'
           AND status = 'Pending'`,
        [order.id],
      );

      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          message: 'Could not confirm the order payment.',
        });
      }

      // 9. Remove only quantities belonging to the exact variants
      // included in this paid order.
      // Preserve quantities added after checkout.
      await client.query(
        `DELETE FROM cart_items c
         USING order_items oi
         WHERE oi.order_id = $1
           AND c.user_id = $2
           AND c.variant_id = oi.variant_id
           AND c.quantity <= oi.quantity`,
        [order.id, order.user_id],
      );

      await client.query(
        `UPDATE cart_items c
         SET quantity = c.quantity - oi.quantity
         FROM order_items oi
         WHERE oi.order_id = $1
           AND c.user_id = $2
           AND c.variant_id = oi.variant_id
           AND c.quantity > oi.quantity`,
        [order.id, order.user_id],
      );

      await client.query('COMMIT');

      return res.status(200).json({
        received: true,
        paid: true,
      });
    } catch (error) {
      await client.query('ROLLBACK');

      console.error(
        'Safepay webhook processing failed:',
        error,
      );

      return res.status(500).json({
        message: 'Webhook processing failed.',
      });
    } finally {
      client.release();
    }
  },
);
