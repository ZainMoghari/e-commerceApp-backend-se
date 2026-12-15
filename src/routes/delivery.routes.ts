import { Router } from 'express';
import { database, transaction } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { createAccount } from '../utils/accounts';
import { bodyObject, emailAddress, id, password, requiredText } from '../utils/validation';

export const deliveryStaffRoutes = Router();
deliveryStaffRoutes.use(authenticate, authorize('admin'));

deliveryStaffRoutes.get('/', async (_req, res) => {
  const { rows } = await database().query(
    `SELECT id, name, email, staff_active AS active FROM users WHERE role = 'delivery' ORDER BY name, id`,
  );
  res.json(rows);
});

deliveryStaffRoutes.post('/', async (req, res) => {
  const input = bodyObject(req.body);
  const account = await createAccount(
    requiredText(input.name, 'a staff name', 100), emailAddress(input.email),
    password(input.password, true), null, 'delivery',
  );
  res.status(201).json({ id: account.id, name: account.name, email: account.email, active: true });
});

deliveryStaffRoutes.patch('/:id', async (req, res) => {
  const staffId = id(req.params.id);
  const body = bodyObject(req.body);
  if (typeof body.active !== 'boolean') throw new ApiError(422, 'Choose an account state.', 'INVALID_FIELD');
  const name = body.name === undefined ? null : requiredText(body.name, 'a staff name', 100);
  const account = await transaction(async (client) => {
    const { rows: [staff] } = await client.query(
      `UPDATE users SET staff_active = $2, name = COALESCE($3, name)
       WHERE id = $1 AND role = 'delivery' RETURNING id, name, email, staff_active AS active`,
      [staffId, body.active, name],
    );
    if (!staff) throw new ApiError(404, 'Delivery staff account not found.', 'STAFF_NOT_FOUND');
    if (!body.active) await client.query('DELETE FROM sessions WHERE user_id = $1', [staffId]);
    return staff;
  });
  res.json(account);
});
