
import 'dotenv/config';
import Safepay from '@sfpy/node-core';

const secretKey = process.env.SAFEPAY_SECRET_KEY;
const apiKey = process.env.SAFEPAY_API_KEY;
const environment = process.env.SAFEPAY_ENV;

if (!secretKey || !apiKey) {
  throw new Error('Safepay credentials are not configured.');
}

if (environment !== 'sandbox' && environment !== 'production') {
  throw new Error('Invalid Safepay environment.');
}

const host =
  environment === 'sandbox'
    ? 'https://sandbox.api.getsafepay.com'
    : 'https://api.getsafepay.com';

const safepay = new Safepay(secretKey, {
  authType: 'secret',
  host,
  timeout: 8000,
});

interface CheckoutInput {
  orderId: string;
  amountInPaisa: number;
}

export async function createSafepayCheckout(input: CheckoutInput) {
  if (
    !Number.isSafeInteger(input.amountInPaisa) ||
    input.amountInPaisa <= 0
  ) {
    throw new Error('Invalid payment amount.');
  }

  const response = await safepay.payments.session.setup({
    merchant_api_key: apiKey,
    intent: 'CYBERSOURCE',
    mode: 'payment',
    entry_mode: 'raw',
    currency: 'PKR',
    amount: input.amountInPaisa,
    metadata: {
      source: 'mobile',
      order_id: input.orderId,
    },
  });

  const trackerToken = response?.data?.tracker?.token;

  if (!trackerToken) {
    throw new Error('Safepay did not return a payment tracker.');
  }

  const passportResponse = await safepay.client.passport.create();
  const passportToken = passportResponse?.data;

  if (typeof passportToken !== 'string' || !passportToken) {
    throw new Error('Safepay did not return an authentication token.');
  }

  const checkoutUrl = safepay.checkout.createCheckoutUrl({
    env: environment as 'sandbox' | 'production',
    tbt: passportToken,
    tracker: trackerToken,
    source: 'mobile',
    order_id: input.orderId,
  });

  return {
    trackerToken,
    checkoutUrl,
  };
}

export async function refundSafepayPayment(tracker: string, amount: number) {
  const response = await safepay.order.cancel.refund(tracker, {
    currency: 'PKR',
    amount,
  });
  return response?.data?.tracker?.token === tracker && response.data.tracker.state === 'TRACKER_REFUNDED';
}

export async function fetchSafepayPayment(trackerToken: string) {
  if (!trackerToken.trim()) {
    throw new Error('Invalid Safepay tracker token.');
  }

  const response = await safepay.reporter.payments.fetch(trackerToken);

  return response?.data;
}
