import { Router } from 'express';
import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { userFields } from '../utils/accounts';
import { address, bodyObject } from '../utils/validation';

export const userRoutes = Router();
userRoutes.use(authenticate, authorize('customer'));

userRoutes.get('/', (_req, res) => {
  res.json(res.locals.session.user);
});

userRoutes.put('/address', async (req, res) => {
  const deliveryAddress = address(bodyObject(req.body).address);
  const { rows: [user] } = await database().query(
    `UPDATE users SET address = $2 WHERE id = $1 RETURNING ${userFields}`,
    [res.locals.session.user.id, deliveryAddress],
  );
  if (!user) throw new ApiError(404, 'Profile not found.', 'USER_NOT_FOUND');
  res.json(user);
});

