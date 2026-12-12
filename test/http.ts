import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Express } from 'express';

interface RequestOptions {
  token?: string;
  body?: object;
  raw?: string;
  headers?: Record<string, string>;
}

export async function startHttp(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
    async request<T = unknown>(method: string, path: string, options: RequestOptions = {}) {
      const { token, body, raw, headers } = options;
      const res = await fetch(base + path, {
        method,
        headers: {
          ...((body || raw) ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : raw,
      });
      const content = await res.text();
      return { status: res.status, headers: res.headers, body: (content ? JSON.parse(content) : null) as T };
    },
  };
}

