import assert from 'node:assert/strict';
import test from 'node:test';
import { invoice } from '../src/utils/invoice';

test('invoice applies the selected method and rounds half a paisa up once', () => {
  assert.deepEqual(invoice(10n, '200.00', 'Credit Card'), {
    subtotal: '0.10', deliveryFee: '200.00', taxRateBps: 500, taxAmount: '0.01', total: '200.11',
  });
  assert.deepEqual(invoice(10n, '200.00', 'Cash on Delivery'), {
    subtotal: '0.10', deliveryFee: '200.00', taxRateBps: 1500, taxAmount: '0.02', total: '200.12',
  });
  assert.equal(invoice(19999n, '0.05', 'Credit Card').total, '210.04');
  assert.equal(invoice(19999n, '0.05', 'Cash on Delivery').total, '230.04');
  assert.throws(() => invoice(999_999_999_999n, '0.00', 'Cash on Delivery'), /total is too large/);
});
