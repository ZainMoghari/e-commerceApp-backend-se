import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { attachDatabasePool } from '@vercel/functions';
import { Pool, type PoolClient } from 'pg';

let pool: Pool | undefined;

export function database(): Pool {
  if (pool) return pool;

  const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_SSL_CA_PATH, DB_SSL_CA_BASE64 } =
    process.env;
  const port = Number(DB_PORT);
  if (!DB_HOST || !DB_NAME || !DB_USER || !DB_PASSWORD ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Configure DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD.');
  }
  if (!DB_SSL_CA_BASE64 && !DB_SSL_CA_PATH) {
    throw new Error('Configure DB_SSL_CA_PATH or DB_SSL_CA_BASE64.');
  }
  const ca = DB_SSL_CA_BASE64
    ? Buffer.from(DB_SSL_CA_BASE64, 'base64').toString('utf8')
    : readFileSync(DB_SSL_CA_PATH!, 'utf8');

  // Tests can restrict the connection to their own schema on a local server.
  const schema = process.env.NODE_ENV === 'test' ? process.env.TEST_DB_SCHEMA : undefined;
  if (schema && (!/^ecommerce_test_[a-f0-9]+$/.test(schema) ||
      !['localhost', '127.0.0.1', '::1'].includes(DB_HOST))) {
    throw new Error('Test schemas require a dedicated local PostgreSQL server.');
  }

  pool = new Pool({
    host: DB_HOST,
    port,
    database: DB_NAME,
    user: DB_USER,
    password: DB_PASSWORD,
    ssl: { ca, rejectUnauthorized: true, ...(isIP(DB_HOST) ? {} : { servername: DB_HOST }) },
    ...(schema ? { options: '-c search_path=' + schema } : {}),
    max: 4,
    connectionTimeoutMillis: 4000,
    idleTimeoutMillis: 5000,
    statement_timeout: 8000,
  });
  pool.on('error', () => console.error('An idle PostgreSQL connection failed.'));
  if (process.env.VERCEL === '1') attachDatabasePool(pool);
  return pool;
}

export async function closeDatabase(): Promise<void> {
  const current = pool;
  pool = undefined;
  await current?.end();
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

