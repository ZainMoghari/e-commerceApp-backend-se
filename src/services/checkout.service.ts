import type { PoolClient } from 'pg';
import { ApiError, errorCode } from '../middleware/error.middleware';
import { readStore, storeTaxRates } from '../routes/store.routes';
import { outOfStock } from '../utils/cart';
import { catalogImage, variantImage } from '../utils/catalog';
import { invoice, type PaymentMethod } from '../utils/invoice';
import { cents } from '../utils/money';

interface SnapshotAttribute {
  name: string;
  value: string;
}

export interface CheckoutItem {
  product_id: number;
  variant_id: string;
  title: string;
  price: string;
  stock: number;
  quantity: number;
  variant_snapshot: SnapshotAttribute[];
  selected_attributes: Record<string, string>;
  image: string | null;
}

export interface CheckoutContact {
  address: string;
  phone: string | null;
  notes: string | null;
}

export type CheckoutInvoice = ReturnType<typeof invoice>;

export async function prepareCheckout(
  client: PoolClient, userId: number, method: PaymentMethod, expectedTotal?: string,
) {
  // Lock selected variants and read their current prices and stock.
  const { rows: items } = await client.query<CheckoutItem>(
    `SELECT
       p.id AS product_id,
       pv.id AS variant_id,
       p.title,
       pv.price,
       CASE WHEN pv.is_active THEN pv.stock ELSE 0 END AS stock,
       c.quantity,
       COALESCE(${variantImage}, ${catalogImage}) AS image,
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

  let subtotal = 0n;

  for (const item of items) {
    if (
      item.quantity < 1 ||
      item.stock < 0 ||
      item.quantity > item.stock
    ) {
      throw outOfStock();
    }

    subtotal += cents(item.price) * BigInt(item.quantity);
  }

  const store = await readStore(client);
  const quote = invoice(subtotal, store.deliveryFee, method, storeTaxRates(store));
  if (expectedTotal !== undefined && cents(expectedTotal) !== cents(quote.total)) {
    throw new ApiError(409, 'Your invoice changed. Review the updated total and try again.', 'INVOICE_CHANGED');
  }

  return { items, quote };
}

export async function confirmOrder(
  client: PoolClient, userId: number, selectedPaymentMethod: PaymentMethod, contact: CheckoutContact,
  items: CheckoutItem[], quote: CheckoutInvoice, paymentReference: string | null = null,
) {
  const productIds = [...new Set(items.map((item) => item.product_id))];
  const stock = await client.query<{ id: string; stock: number; is_active: boolean }>(
    `SELECT id, stock, is_active FROM product_variants
     WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
    [items.map((item) => item.variant_id)],
  );
  const available = new Map(stock.rows.map((row) => [row.id, row]));
  for (const item of items) {
    const variant = available.get(item.variant_id);
    if (!variant?.is_active || item.quantity > variant.stock) throw outOfStock();
  }
  await client.query('SELECT id FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE', [productIds]);

  const {
    rows: [{ id: orderId }],
  } = await client.query<{ id: number }>(
    `INSERT INTO orders
      (user_id, total, status, delivery_address, payment_method, created_at, subtotal, delivery_fee, tax_rate_bps, tax_amount, payment_status, payment_reference, delivery_phone, delivery_notes)
     VALUES ($1, $2, 'Pending', $3, $4, now(), $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [userId, quote.total, contact.address, selectedPaymentMethod,
      quote.subtotal, quote.deliveryFee, quote.taxRateBps, quote.taxAmount, paymentReference ? 'Paid' : 'Pending', paymentReference, contact.phone, contact.notes],
  );

  // Store a permanent snapshot of all purchased attributes.
  for (const item of items) {
    const snapshot = item.variant_snapshot.concat(
      Object.entries(item.selected_attributes).map(([name, value]) => ({ name, value })),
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
          variant_snapshot,
          image_snapshot,
          variant_id_snapshot
        )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $3)`,
      [
        orderId,
        item.product_id,
        item.variant_id,
        item.title,
        item.quantity,
        item.price,
        JSON.stringify(snapshot),
        item.image,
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
      throw new Error('Locked variant stock changed during order confirmation.');
    }
  }

  await writeProductStock(client, productIds);
  return orderId;
}

export async function restoreStock(client: PoolClient, orderId: number): Promise<void> {
  try {
    // Old orders without a stored variant used the product's default variant.
    const { rows: targets } = await client.query<{ variant_id: string; product_id: number; quantity: string }>(
      `SELECT COALESCE(oi.variant_id, fallback.id) AS variant_id,
         oi.product_id, sum(oi.quantity) AS quantity
       FROM order_items oi
       LEFT JOIN product_variants fallback ON fallback.product_id = oi.product_id
         AND fallback.is_default AND oi.variant_id IS NULL AND oi.variant_id_snapshot IS NULL
       WHERE oi.order_id = $1 AND oi.product_id IS NOT NULL
         AND COALESCE(oi.variant_id, fallback.id) IS NOT NULL
       GROUP BY 1, 2 ORDER BY 1`, [orderId],
    );
    if (!targets.length) return;
    await client.query(
      'SELECT id FROM product_variants WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
      [targets.map((row) => row.variant_id)],
    );
    const productIds = [...new Set(targets.map((row) => row.product_id))];
    await client.query('SELECT id FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE', [productIds]);
    await client.query(
      `UPDATE product_variants pv SET stock = pv.stock + restored.quantity
       FROM jsonb_to_recordset($1::jsonb) AS restored(variant_id bigint, quantity bigint)
       WHERE pv.id = restored.variant_id`,
      [JSON.stringify(targets)],
    );
    await writeProductStock(client, productIds);
  } catch (error) {
    if (errorCode(error) === '22003') {
      throw new ApiError(409, 'Reduce the product stock before cancelling this order.', 'STOCK_LIMIT');
    }
    throw error;
  }
}

async function writeProductStock(client: PoolClient, productIds: number[]) {
  await client.query(
    `UPDATE products p SET stock = (
       SELECT COALESCE(SUM(pv.stock), 0) FROM product_variants pv
       WHERE pv.product_id = p.id AND pv.is_active
     ) WHERE p.id = ANY($1::int[])`, [productIds],
  );
}
