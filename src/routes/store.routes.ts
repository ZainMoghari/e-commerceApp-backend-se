import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { bodyObject, integer, phoneNumber, price, requiredText } from '../utils/validation';

export const storeRoutes = Router();

const fields = `store_name AS "storeName", delivery_name AS "deliveryName", address,
  phone, working_hours AS "workingHours", delivery_fee AS "deliveryFee",
  card_tax_rate_bps AS "cardTaxRateBps", cod_tax_rate_bps AS "codTaxRateBps"`;

export function storeTaxRates(store: { cardTaxRateBps: number; codTaxRateBps: number }) {
  return { 'Credit Card': store.cardTaxRateBps, 'Cash on Delivery': store.codTaxRateBps };
}

export async function readStore(client: Pool | PoolClient) {
  const { rows: [settings] } = await client.query<{ deliveryFee: string; cardTaxRateBps: number; codTaxRateBps: number }>(
    `SELECT ${fields} FROM store_settings WHERE id`,
  );
  return settings;
}

storeRoutes.get('/store-settings', async (_req, res) => {
  res.json(await readStore(database()));
});

storeRoutes.put('/admin/store-settings', authenticate, authorize('admin'), async (req, res) => {
  const input = bodyObject(req.body);
  const phone = phoneNumber(input.phone);
  const hours = input.workingHours == null || input.workingHours === ''
    ? null : requiredText(input.workingHours, 'working hours', 250);
  const { rows: [settings] } = await database().query(
    `UPDATE store_settings SET store_name=$1, delivery_name=$2, address=$3,
       phone=$4, working_hours=$5, delivery_fee=$6,
       card_tax_rate_bps=COALESCE($7, card_tax_rate_bps), cod_tax_rate_bps=COALESCE($8, cod_tax_rate_bps)
     WHERE id RETURNING ${fields}`,
    [
      requiredText(input.storeName, 'a store name', 100),
      requiredText(input.deliveryName, 'a delivery service name', 100),
      requiredText(input.address, 'a store address', 500),
      phone, hours, price(input.deliveryFee),
      input.cardTaxRateBps === undefined ? null : integer(input.cardTaxRateBps, 'card tax rate', 0, 10000),
      input.codTaxRateBps === undefined ? null : integer(input.codTaxRateBps, 'COD tax rate', 0, 10000),
    ],
  );
  res.json(settings);
});
