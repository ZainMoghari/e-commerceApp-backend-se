import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { database } from '../config/db';
import type { Role, User } from '../utils/accounts';
import { ApiError } from './error.middleware';

interface Session {
  user: User;
  tokenHash: string;
}

declare global {
  namespace Express {
    interface Locals {
      session: Session;
    }
  }
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const authenticate: RequestHandler = async (req, res, next) => {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('Authorization') ?? '')?.[1];
  const unauthorized = new ApiError(401, 'Please log in to continue.', 'INVALID_SESSION');
  if (!token) throw unauthorized;

  const hashed = tokenHash(token);
  const { rows: [user] } = await database().query<User>(
    `SELECT u.id, u.name, u.email, u.role, u.address, u.phone
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()
       AND (u.role IN ('customer', 'admin') OR (u.role = 'delivery' AND u.staff_active))`,
    [hashed],
  );
  if (!user) throw unauthorized;
  res.locals.session = { user, tokenHash: hashed };
  next();
};

export function authorize(role: Role): RequestHandler {
  return (_req, res, next) => {
    if (res.locals.session.user.role !== role) {
      throw new ApiError(403, 'You do not have permission to do that.', 'FORBIDDEN');
    }
    next();
  };
}

