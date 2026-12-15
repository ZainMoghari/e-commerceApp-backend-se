import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { bodyObject, price, requiredText } from '../utils/validation';

export const storeRoutes = Router();

const fields = `store_name AS "storeName", delivery_name AS "deliveryName", address,
  phone, working_hours AS "workingHours", delivery_fee AS "deliveryFee"`;

export async function readStore(client: Pool | PoolClient) {
  const { rows: [settings] } = await client.query<{ deliveryFee: string }>(
    `SELECT ${fields} FROM store_settings WHERE id`,
  );
  return settings;
}

storeRoutes.get('/store-settings', async (_req, res) => {
  res.json(await readStore(database()));
});

storeRoutes.put('/admin/store-settings', authenticate, authorize('admin'), async (req, res) => {
  const input = bodyObject(req.body);
  const phone = input.phone == null || input.phone === '' ? null : requiredText(input.phone, 'a contact number', 30);
  if (phone && (!/^\+?[\d ()-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, '')))) {
    throw new ApiError(422, 'Enter a valid contact number.', 'INVALID_PHONE');
  }
  const hours = input.workingHours == null || input.workingHours === ''
    ? null : requiredText(input.workingHours, 'working hours', 250);
  const { rows: [settings] } = await database().query(
    `UPDATE store_settings SET store_name=$1, delivery_name=$2, address=$3,
       phone=$4, working_hours=$5, delivery_fee=$6 WHERE id RETURNING ${fields}`,
    [
      requiredText(input.storeName, 'a store name', 100),
      requiredText(input.deliveryName, 'a delivery service name', 100),
      requiredText(input.address, 'a store address', 500),
      phone, hours, price(input.deliveryFee),
    ],
  );
  res.json(settings);
});
