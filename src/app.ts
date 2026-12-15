
import cors from 'cors';
import express from 'express';
import { database } from './config/db';
import { ApiError, handleError } from './middleware/error.middleware';
import { authRoutes } from './routes/auth.routes';
import { cartRoutes } from './routes/cart.routes';
import { adminOrderRoutes, deliveryOrderRoutes, orderRoutes } from './routes/order.routes';
import { deliveryStaffRoutes } from './routes/delivery.routes';
import { productRoutes } from './routes/product.routes';
import { userRoutes } from './routes/user.routes';
import { safepayWebhookRoutes } from './routes/safepay-webhook.routes';
import { storeRoutes } from './routes/store.routes';

const app = express();

app.disable('x-powered-by');

if (process.env.VERCEL === '1') {
  app.set('trust proxy', 1);
}

const allowedOrigins = process.env.CORS_ORIGINS
  ?.split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const allowLocalWeb =
  !allowedOrigins?.length &&
  process.env.NODE_ENV !== 'production' &&
  process.env.VERCEL !== '1';

app.use(cors({
  origin(origin, callback) {
    const url = origin && URL.canParse(origin) ? new URL(origin) : null;

    const local =
      url &&
      ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

    callback(
      null,
      Boolean(
        !origin ||
        allowedOrigins?.includes(origin) ||
        (allowLocalWeb && local),
      ),
    );
  },
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Safepay webhook must receive the raw request body.
app.use('/api/webhooks/safepay', safepayWebhookRoutes);

// Allow compressed product images to be sent to Gemini.
app.use(express.json({ limit: '8mb' }));

app.get('/health', async (_req, res) => {
  try {
    await database().query('SELECT 1 FROM store_settings WHERE id AND card_tax_rate_bps IS NOT NULL');
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

app.get('/', (_req, res) => {
  res.json({ message: 'Hyper Shop API' });
});

if (process.env.NODE_ENV !== 'production') {
  app.get('/api/test', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/db-test', async (_req, res) => {
    try {
      await database().query('SELECT 1');
      res.json({ status: 'connected' });
    } catch {
      res.status(503).json({
        message: 'Database unavailable.',
        code: 'DATABASE_UNAVAILABLE',
      });
    }
  });
}

app.use('/api/auth', authRoutes);
app.use('/api', productRoutes);
app.use('/api', storeRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/me', userRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/admin/orders', adminOrderRoutes);
app.use('/api/admin/delivery-staff', deliveryStaffRoutes);
app.use('/api/delivery/orders', deliveryOrderRoutes);

app.use((_req, _res, next) =>
  next(new ApiError(404, 'Route not found.', 'NOT_FOUND')),
);

app.use(handleError);

export default app;
