import { hash } from 'bcryptjs';
import { transaction } from '../config/db';
import { ApiError } from '../middleware/error.middleware';

export type Role = 'customer' | 'admin' | 'delivery';

export interface User {
  id: number;
  name: string;
  email: string;
  role: Role;
  address: string | null;
  phone?: string | null;
}

export const userFields = 'id, name, email, role, address, phone';

export async function createAccount(
  name: string, email: string, password: string, address: string | null, role: Role,
): Promise<User> {
  const passwordHash = await hash(password, 12);
  return transaction(async (client) => {
    // Serialize writes for a normalized email, including differently cased legacy accounts.
    await client.query('SELECT pg_advisory_xact_lock(120936, hashtext($1))', [email]);
    const existing = await client.query('SELECT 1 FROM users WHERE lower(email) = $1', [email]);
    if (!existing.rowCount) {
      const { rows } = await client.query<User>(
        `INSERT INTO users (name, email, password_hash, address, role, created_at)
         VALUES ($1, $2, $3, $4, $5, now()) ON CONFLICT (email) DO NOTHING RETURNING ${userFields}`,
        [name, email, passwordHash, address, role],
      );
      if (rows[0]) return rows[0];
    }
    throw new ApiError(409, 'An account with that email already exists.', 'EMAIL_EXISTS');
  });
}

