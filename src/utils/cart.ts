import type { PoolClient } from 'pg';
import { transaction } from '../config/db';
import { ApiError } from '../middleware/error.middleware';

export function withLockedCart<T>(
  userId: number, work: (client: PoolClient, customer: { address: string | null; phone: string | null }) => Promise<T>,
): Promise<T> {
  return transaction(async (client) => {
    // Cart writes and checkout take the same lock, even when there are no cart items.
    const { rows: [customer] } = await client.query<{ address: string | null; phone: string | null }>(
      'SELECT address, phone FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId],
    );
    if (!customer) throw new ApiError(404, 'Profile not found.', 'USER_NOT_FOUND');
    return work(client, customer);
  });
}

export function outOfStock(): ApiError {
  return new ApiError(409, 'There is not enough stock for the requested quantity.', 'OUT_OF_STOCK');
}

