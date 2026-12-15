import { randomUUID } from 'node:crypto';
import { database } from '../config/db';
import { ApiError } from '../middleware/error.middleware';
import { withLockedCart } from '../utils/cart';
import { cents } from '../utils/money';
import { confirmOrder, prepareCheckout, type CheckoutContact, type CheckoutItem } from './checkout.service';
import { createSafepayCheckout, fetchSafepayPayment } from './safepay.service';
import { processRefund } from './refund.service';

type AttemptStatus = 'Creating' | 'Pending' | 'Paid' | 'Failed' | 'Cancelled' | 'Expired';

interface Attempt {
  id: string;
  user_id: number;
  status: AttemptStatus;
  tracker: string | null;
  checkout_url: string | null;
  subtotal: string;
  delivery_fee: string;
  tax_rate_bps: number;
  tax_amount: string;
  total: string;
  delivery_address: string;
  delivery_phone: string | null;
  delivery_notes: string | null;
  items: CheckoutItem[];
  order_id: number | null;
  provider_terminal: boolean;
  order_number?: number;
  refund_status: string | null;
  expires_at: Date;
}

export function attemptId(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) {
    throw new ApiError(400, 'Enter a valid payment attempt ID.', 'INVALID_ID');
  }
  return value;
}

function invoiceOf(a: Attempt) {
  return { subtotal: a.subtotal, deliveryFee: a.delivery_fee, taxRateBps: a.tax_rate_bps,
    taxAmount: a.tax_amount, total: a.total };
}

function response(a: Attempt, includeUrl = false) {
  return {
    attemptId: a.id, paymentStatus: a.status, paymentMethod: 'Credit Card',
    orderId: a.order_id, orderNumber: a.order_number, refundStatus: a.refund_status,
    total: a.total, invoice: invoiceOf(a),
    ...(includeUrl ? { checkoutUrl: a.checkout_url } : {}),
  };
}

async function getAttempt(id: string, userId: number) {
  const { rows: [a] } = await database().query<Attempt>(
    `SELECT a.*, o.order_number FROM payment_attempts a LEFT JOIN orders o ON o.id = a.order_id
     WHERE a.id = $1 AND a.user_id = $2`, [id, userId],
  );
  if (!a) throw new ApiError(404, 'Payment attempt could not be found.', 'ATTEMPT_NOT_FOUND');
  return a;
}

export async function checkAttempt(id: string, userId: number, cancel = false) {
  const a = await getAttempt(id, userId);
  if (cancel && a.status !== 'Paid') {
    await database().query(
      `UPDATE payment_attempts SET status = CASE WHEN expires_at <= now() THEN 'Expired' ELSE 'Cancelled' END,
         provider_terminal = provider_terminal OR status = 'Creating'
       WHERE id = $1 AND user_id = $2 AND status IN ('Creating', 'Pending', 'Failed')`, [id, userId],
    );
    return response(await getAttempt(id, userId));
  }
  if (a.tracker && a.status !== 'Paid' && !a.refund_status) {
    await reconcileTracker(a);
  }
  await database().query(
    `UPDATE payment_attempts SET status = 'Expired', provider_terminal = provider_terminal OR tracker IS NULL
     WHERE id = $1 AND user_id = $2 AND expires_at <= now() AND status IN ('Pending', 'Creating')`, [id, userId],
  );
  return response(await getAttempt(id, userId));
}

async function reconcileTracker(a: Attempt) {
  let data;
  try {
    data = await fetchSafepayPayment(a.tracker!);
  } catch {
    throw new ApiError(502, 'Could not retrieve payment status from Safepay.', 'PAYMENT_STATUS_UNAVAILABLE');
  }
  const tracker = data?.tracker ?? data;
  const amount = tracker?.purchase_totals?.base_amount;
  if (tracker?.token !== a.tracker || tracker.metadata?.order_id?.value !== 'checkout_' + a.id ||
      amount?.currency !== 'PKR' || Number(amount.amount) !== Number(cents(a.total)) ||
      typeof tracker.state !== 'string') {
    throw new ApiError(502, 'Safepay returned an invalid payment response.', 'INVALID_PAYMENT_RESPONSE');
  }
  const terminalStatuses: Record<string, AttemptStatus> = {
    TRACKER_CANCELLED: 'Cancelled', TRACKER_EXPIRED: 'Expired', TRACKER_REVERSED: 'Failed',
    TRACKER_VOIDED: 'Failed', TRACKER_REFUNDED: 'Failed',
  };
  if (tracker.state === 'TRACKER_ENDED') {
    await applyAttemptPayment(a.id, tracker.token, Number(amount.amount), amount.currency, 'Paid');
  } else if (Object.hasOwn(terminalStatuses, tracker.state)) {
    await applyAttemptPayment(a.id, tracker.token, Number(amount.amount), amount.currency,
      terminalStatuses[tracker.state], true, tracker.state === 'TRACKER_REFUNDED');
  } else if (a.expires_at <= new Date() && ['TRACKER_STARTED', 'TRACKER_ENROLLED'].includes(tracker.state)) {
    await applyAttemptPayment(a.id, tracker.token, Number(amount.amount), amount.currency, 'Expired', true);
  }
}

export async function startCardCheckout(
  userId: number, contact: CheckoutContact, expectedTotal?: string,
) {
  const pool = database();
  const { rows: [previous] } = await pool.query<Attempt>(
    'SELECT * FROM payment_attempts WHERE user_id = $1 AND NOT provider_terminal', [userId],
  );
  if (previous?.tracker) {
    if (previous.status === 'Pending' || previous.status === 'Creating') {
      await reconcileTracker(previous).catch((error: unknown) => {
        if (!(error instanceof ApiError && error.code === 'PAYMENT_STATUS_UNAVAILABLE')) throw error;
      });
    } else {
      await reconcileTracker(previous);
    }
    const refreshed = await getAttempt(previous.id, userId);
    if (refreshed.order_id) return response(refreshed);
  }

  const result = await withLockedCart(userId, async (client) => {
    await client.query(
      `UPDATE payment_attempts SET status = 'Expired', provider_terminal = tracker IS NULL
       WHERE user_id = $1 AND NOT provider_terminal AND (
         (status = 'Creating' AND created_at < now() - interval '1 minute') OR expires_at <= now()
       )`, [userId],
    );
    const { items, quote } = await prepareCheckout(client, userId, 'Credit Card', expectedTotal);
    if (cents(quote.total) === 0n) {
      throw new ApiError(422, 'Choose cash on delivery for an order with a zero total.', 'ZERO_CARD_TOTAL');
    }
    // Live hosted trackers can still capture funds. Reuse the original tracker on retries.
    const { rows: [active] } = await client.query<Attempt & { matches: boolean }>(
      `SELECT *, items = $2::jsonb AND total = $3 AND subtotal = $4 AND tax_rate_bps = $5
         AND delivery_fee = $6 AND delivery_address = $7 AND delivery_phone IS NOT DISTINCT FROM $8::text
         AND delivery_notes IS NOT DISTINCT FROM $9::text AND expires_at > now() AS matches
       FROM payment_attempts WHERE user_id = $1 AND NOT provider_terminal FOR UPDATE`,
      [userId, JSON.stringify(items.map(snapshotItem)), quote.total, quote.subtotal, quote.taxRateBps,
        quote.deliveryFee, contact.address, contact.phone, contact.notes],
    );
    if (active) {
      if (!active.checkout_url) {
        throw new ApiError(409, 'Safepay is still opening. Please try again shortly.', 'PAYMENT_CREATING');
      }
      if (!active.matches) {
        throw new ApiError(409, 'Your previous Safepay session can still accept payment. Close it in Safepay or wait for it to expire before using a different cart.', 'PAYMENT_STILL_OPEN');
      }
      await client.query("UPDATE payment_attempts SET status = 'Pending' WHERE id = $1", [active.id]);
      return { a: { ...active, status: 'Pending' as const }, create: false };
    }
    const { rows: [a] } = await client.query<Attempt>(
      `INSERT INTO payment_attempts (id, user_id, subtotal, delivery_fee, tax_rate_bps, tax_amount, total,
         delivery_address, delivery_phone, delivery_notes, items)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING *`,
      [randomUUID(), userId, quote.subtotal, quote.deliveryFee, quote.taxRateBps, quote.taxAmount, quote.total,
        contact.address, contact.phone, contact.notes, JSON.stringify(items.map(snapshotItem))],
    );
    return { a, create: true };
  });

  if (!result.create) return response(result.a, true);
  try {
    const payment = await createSafepayCheckout({ orderId: 'checkout_' + result.a.id,
      amountInPaisa: Number(cents(result.a.total)) });
    const { rows: [a] } = await pool.query<Attempt>(
      `UPDATE payment_attempts SET tracker = $2, checkout_url = $3, status = 'Pending', expires_at = now() + interval '61 minutes'
       WHERE id = $1 AND status = 'Creating' RETURNING *`,
      [result.a.id, payment.trackerToken, payment.checkoutUrl],
    );
    if (!a) throw new Error('Payment session is no longer open.');
    return response(a, true);
  } catch {
    // The URL was never exposed to the customer, so an incomplete setup cannot be charged.
    await pool.query(
      "UPDATE payment_attempts SET status = 'Failed', provider_terminal = true WHERE id = $1 AND status = 'Creating'",
      [result.a.id],
    );
    throw new ApiError(502, 'Could not start the online payment. Please try again.', 'PAYMENT_SESSION_FAILED');
  }
}

function snapshotItem(item: CheckoutItem): CheckoutItem {
  return { ...item, stock: 0 };
}

export async function applyAttemptPayment(
  id: string, tracker: string, amount: number, currency: string,
  status: AttemptStatus, terminal = false, refunded = false, chargedAt?: Date,
) {
  const { rows: [owner] } = await database().query<{ user_id: number }>(
    'SELECT user_id FROM payment_attempts WHERE id = $1', [id],
  );
  if (!owner) throw new ApiError(404, 'Payment attempt could not be found.', 'ATTEMPT_NOT_FOUND');
  const needsRefund = await withLockedCart(owner.user_id, async (client) => {
    const { rows: [a] } = await client.query<Attempt>('SELECT * FROM payment_attempts WHERE id = $1 FOR UPDATE', [id]);
    if (a.tracker !== tracker || currency !== 'PKR' || Number(cents(a.total)) !== amount) {
      throw new ApiError(409, 'Payment does not match this checkout.', 'PAYMENT_AMOUNT_MISMATCH');
    }
    if (refunded && a.refund_status) {
      await client.query("UPDATE payment_attempts SET refund_status = 'Refunded' WHERE id = $1", [id]);
    }
    if (a.order_id || a.refund_status) return status === 'Paid' && a.refund_status === 'Pending';
    if (status !== 'Paid') {
      await client.query(
        `UPDATE payment_attempts SET status = CASE WHEN status IN ('Cancelled', 'Expired') THEN status ELSE $2 END,
           provider_terminal = provider_terminal OR $3 WHERE id = $1`, [id, status, terminal],
      );
      return false;
    }

    if (['Pending', 'Failed'].includes(a.status) && !a.provider_terminal && (chargedAt ?? new Date()) <= a.expires_at) {
      try {
        const orderId = await confirmOrder(client, a.user_id, 'Credit Card', {
          address: a.delivery_address, phone: a.delivery_phone, notes: a.delivery_notes,
        }, a.items, invoiceOf(a), tracker);
        await client.query(
          "UPDATE payment_attempts SET order_id = $2, status = 'Paid', provider_terminal = true, checkout_url = NULL WHERE id = $1",
          [id, orderId],
        );
        // Subtract only purchased quantities with the same selected options.
        const bought = JSON.stringify(a.items);
        const purchased = `jsonb_to_recordset($2::jsonb)
          AS i(variant_id bigint, quantity int, selected_attributes jsonb)`;
        await client.query(
          `DELETE FROM cart_items c USING ${purchased}
           WHERE c.user_id = $1 AND c.variant_id = i.variant_id
             AND c.selected_attributes = i.selected_attributes AND c.quantity <= i.quantity`, [a.user_id, bought],
        );
        await client.query(
          `UPDATE cart_items c SET quantity = c.quantity - i.quantity FROM ${purchased}
           WHERE c.user_id = $1 AND c.variant_id = i.variant_id
             AND c.selected_attributes = i.selected_attributes AND c.quantity > i.quantity`, [a.user_id, bought],
        );
        return false;
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'OUT_OF_STOCK')) throw error;
      }
    }
    await client.query(
      `UPDATE payment_attempts SET status = CASE WHEN status IN ('Cancelled', 'Expired') THEN status
           WHEN expires_at <= now() THEN 'Expired' ELSE 'Failed' END,
         provider_terminal = true, checkout_url = NULL, refund_status = 'Pending' WHERE id = $1`, [id],
    );
    return true;
  });
  if (needsRefund) await processRefund('payment_attempts', id);
}
