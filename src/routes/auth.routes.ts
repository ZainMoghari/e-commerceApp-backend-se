import { randomBytes } from 'node:crypto';
import { compare } from 'bcryptjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { database } from '../config/db';
import { authenticate, tokenHash } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { createAccount, userFields, type User } from '../utils/accounts';
import { address, bodyObject, emailAddress, password, requiredText } from '../utils/validation';

export const authRoutes = Router();
const limitLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many login attempts. Please try again later.', code: 'RATE_LIMITED' },
});

// A fixed dummy hash keeps bcrypt work comparable for unknown email addresses.
const dummyHash = '$2b$12$yN6n8YEY/01eq9q5S/z9Be7XujubIe.A7O2E9ZFtjYXv1TTtmkKoe';

authRoutes.post('/register', async (req, res) => {
  const input = bodyObject(req.body);
  const user = await createAccount(
    requiredText(input.name, 'a name', 100), emailAddress(input.email),
    password(input.password, true), address(input.address), 'customer',
  );
  res.status(201).json(user);
});

authRoutes.post('/login', limitLogin, async (req, res) => {
  const input = bodyObject(req.body);
  const email = emailAddress(input.email);
  const secret = password(input.password);
  const { rows } = await database().query<User & { password_hash: string }>(
    `SELECT ${userFields}, password_hash FROM users WHERE lower(email) = $1
       AND (role <> 'delivery' OR staff_active) LIMIT 2`, [email],
  );
  // An older database could contain two accounts whose emails differ only by case.
  const account = rows.length === 1 ? rows[0] : undefined;
  const matches = await compare(secret, account?.password_hash ?? dummyHash);
  if (!account || !matches || !['customer', 'admin', 'delivery'].includes(account.role)) {
    throw new ApiError(401, 'Incorrect email or password.', 'INVALID_CREDENTIALS');
  }

  const hours = Number(process.env.SESSION_TTL_HOURS || '24');
  if (!Number.isInteger(hours) || hours < 1 || hours > 8760) {
    throw new Error('SESSION_TTL_HOURS must be from 1 to 8760.');
  }
  const token = randomBytes(32).toString('base64url');
  const session = await database().query(
    `INSERT INTO sessions (user_id, token_hash, created_at, expires_at)
     SELECT id, $2, now(), now() + $3 * interval '1 hour'
     FROM users WHERE id = $1 AND (role <> 'delivery' OR staff_active)
     FOR SHARE`,
    [account.id, tokenHash(token), hours],
  );
  if (!session.rowCount) throw new ApiError(401, 'Incorrect email or password.', 'INVALID_CREDENTIALS');
  const { password_hash: _hash, ...user } = account;
  res.json({ token, user });
});

authRoutes.post('/logout', authenticate, async (_req, res) => {
  await database().query('DELETE FROM sessions WHERE token_hash = $1', [res.locals.session.tokenHash]);
  res.status(204).end();
});

