import { database } from '../config/db';
import { cents } from '../utils/money';
import { fetchSafepayPayment, refundSafepayPayment } from './safepay.service';

type RefundTable = 'orders' | 'payment_attempts';

export async function processRefund(table: RefundTable, id: number | string) {
  const reference = table === 'orders' ? 'payment_reference' : 'tracker';
  const { rows: [payment] } = await database().query<{ tracker: string | null; total: string }>(
    `UPDATE ${table} SET refund_status = 'Processing' WHERE id = $1 AND refund_status = 'Pending'
     RETURNING ${reference} AS tracker, total`, [id],
  );
  if (!payment) return;
  let confirmed = false;
  try {
    if (payment.tracker) {
      confirmed = await refundSafepayPayment(payment.tracker, Number(cents(payment.total)));
    }
  } catch {
    // Ambiguous provider responses must be reconciled before any further refund request.
    console.error('Safepay refund needs review', { table, id });
  }
  await database().query(
    `UPDATE ${table} SET refund_status = $2 WHERE id = $1 AND refund_status = 'Processing'`,
    [id, confirmed ? 'Refunded' : 'Manual review required'],
  );
}

export async function reconcileRefund(table: RefundTable, id: number | string) {
  await processRefund(table, id);
  const reference = table === 'orders' ? 'payment_reference' : 'tracker';
  const { rows: [payment] } = await database().query<{ tracker: string; refund_status: string }>(
    `SELECT ${reference} AS tracker, refund_status FROM ${table} WHERE id = $1 AND refund_status IS NOT NULL`, [id],
  );
  if (!payment) return null;
  if (!payment.tracker || payment.refund_status === 'Refunded') return payment.refund_status;
  const data = await fetchSafepayPayment(payment.tracker);
  const tracker = data?.tracker ?? data;
  if (tracker?.token === payment.tracker && tracker.state === 'TRACKER_REFUNDED') {
    await database().query(`UPDATE ${table} SET refund_status = 'Refunded' WHERE id = $1`, [id]);
    return 'Refunded';
  }
  return payment.refund_status;
}
