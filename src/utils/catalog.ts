import type { PoolClient } from 'pg';
import { ApiError } from '../middleware/error.middleware';

export const mainImage = `COALESCE(NULLIF(btrim(p.image), ''), (
  SELECT pi.image_url FROM product_images pi
  WHERE pi.product_id = p.id AND btrim(pi.image_url) <> ''
  ORDER BY pi.is_primary DESC, pi.sort_order, pi.id LIMIT 1
))`;

export const variantImage = `(SELECT vi.image_url FROM variant_images vi
  WHERE vi.variant_id = pv.id AND btrim(vi.image_url) <> '' ORDER BY vi.sort_order LIMIT 1)`;

export const catalogImage = `COALESCE(${mainImage}, (
  SELECT vi.image_url FROM product_variants v JOIN variant_images vi ON vi.variant_id = v.id
  WHERE v.product_id = p.id AND v.is_active AND btrim(vi.image_url) <> ''
  ORDER BY v.is_default DESC, v.id, vi.sort_order LIMIT 1
))`;

// A store day is based on the order's placement time in Pakistan.
export const salesToday = `
  SELECT oi.product_id, SUM(oi.quantity)::float8 AS units
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.id
  CROSS JOIN (
    SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Karachi') AS midnight
  ) store_day
  WHERE o.created_at >= (store_day.midnight AT TIME ZONE 'Asia/Karachi')
    AND o.created_at < ((store_day.midnight + interval '1 day') AT TIME ZONE 'Asia/Karachi')
  AND o.status IN ('Pending', 'Processing', 'Ready for Delivery', 'Shipped', 'Completed')
    AND o.payment_status <> 'Failed'
    AND ((o.payment_method = 'Credit Card' AND o.payment_status = 'Paid')
      OR (o.payment_method = 'Cash on Delivery' AND o.status = 'Completed'))
  GROUP BY oi.product_id
`;

export const reviewSummary = `
  SELECT product_id, round(avg(rating), 1)::float8 AS rating, count(*)::int AS count
  FROM product_reviews
  GROUP BY product_id
`;

export function reviewEligibility(productId: string, userId: string) {
  return `EXISTS (
    SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE oi.product_id = ${productId} AND o.user_id = ${userId}
      AND o.status = 'Completed'
      AND o.payment_status <> 'Failed'
      AND (o.payment_method = 'Cash on Delivery' OR o.payment_status = 'Paid')
  )`;
}

export async function syncProductInventory(client: PoolClient, productId: number) {
  const { rows: [inventory] } = await client.query<{ stock: string; price: string | null }>(
    `SELECT COALESCE(SUM(stock) FILTER (WHERE is_active), 0) AS stock,
            MAX(price) FILTER (WHERE is_default) AS price
     FROM product_variants WHERE product_id = $1`,
    [productId],
  );
  if (Number(inventory.stock) > 2_147_483_647) {
    throw new ApiError(422, 'Total product stock is too large.', 'STOCK_LIMIT');
  }
  await client.query(
    'UPDATE products SET stock = $2, price = COALESCE($3, price) WHERE id = $1',
    [productId, inventory.stock, inventory.price],
  );
}
