import assert from 'node:assert/strict';
import test from 'node:test';
import { startHttp } from './http';

test('HTTP health, CORS, JSON errors and authentication without a database', async (t) => {
  const previousEnv = { ...process.env };
  process.env.DB_HOST = '';
  process.env.CORS_ORIGINS = 'https://flutter.example';
  const { default: app } = await import('../src/app.js');
  const { close, request } = await startHttp(app);
  t.after(async () => {
    await close();
    process.env = previousEnv;
  });
  assert.deepEqual((await request('GET', '/')).body, { message: 'Hyper Shop API' });
  assert.deepEqual((await request('GET', '/api/test')).body, { status: 'ok' });
  const dbCheck = await request('GET', '/api/db-test');
  assert.equal(dbCheck.status, 503);
  assert.deepEqual(dbCheck.body, { message: 'Database unavailable.', code: 'DATABASE_UNAVAILABLE' });
  const unknown = await request('GET', '/api/unknown');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { message: 'Route not found.', code: 'NOT_FOUND' });
  assert.equal((await request('GET', '/api/cart')).status, 401);
  assert.equal((await request('GET', '/api/me', { token: 'malformed' })).status, 401);
  assert.equal((await request('POST', '/api/auth/register', { raw: '{' })).status, 400);
  assert.equal((await request('POST', '/api/auth/register', { body: [] })).status, 400);
  assert.equal((await request('POST', '/api/auth/register', { body: {} })).status, 422);
  assert.equal((await request('POST', '/api/auth/register', {
  raw: JSON.stringify({
    name: 'x'.repeat(8 * 1024 * 1024 + 100),
  }),
})).status, 413);
  const preflight = await request('OPTIONS', '/api/me/address', { headers: {
    Origin: 'https://flutter.example',
    'Access-Control-Request-Method': 'PUT',
    'Access-Control-Request-Headers': 'authorization,content-type',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://flutter.example');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type,Authorization');
  const otherOrigin = await request('GET', '/api/test', { headers: { Origin: 'https://other.example' } });
  assert.equal(otherOrigin.headers.get('access-control-allow-origin'), null);
});

