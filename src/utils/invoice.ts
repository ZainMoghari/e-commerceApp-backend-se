import { cents, decimal } from './money';
import { ApiError } from '../middleware/error.middleware';

export const paymentMethods = ['Cash on Delivery', 'Credit Card'] as const;
export type PaymentMethod = typeof paymentMethods[number];
export const taxRates = { 'Cash on Delivery': 1500, 'Credit Card': 500 } as const;

export function invoice(subtotal: bigint, fee: string, method: PaymentMethod, rates: Record<PaymentMethod, number> = taxRates) {
  const taxRateBps = rates[method];
  const tax = (subtotal * BigInt(taxRateBps) + 5000n) / 10000n;
  const total = subtotal + tax + cents(fee);
  if (total > 999_999_999_999n) {
    throw new ApiError(422, 'Your order total is too large.', 'ORDER_TOTAL_LIMIT');
  }
  return {
    subtotal: decimal(subtotal), deliveryFee: fee, taxRateBps,
    taxAmount: decimal(tax), total: decimal(total),
  };
}
