import { readFileSync } from 'node:fs';
import { closeDatabase, transaction } from '../config/db';

async function main() {
  const files = ['001_catalog.sql', '002_store_operations.sql', '003_checkout_delivery.sql'];
  const requested = process.argv[2];
  if (requested && !files.includes(requested)) throw new Error('Unknown migration.');
  for (const file of requested ? [requested] : files) {
    const applied = await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(120936, 3)');
      await client.query(`CREATE TABLE IF NOT EXISTS hyper_shop_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      const existing = await client.query(
        'SELECT 1 FROM hyper_shop_migrations WHERE name = $1 OR name = $2',
        [file, '003_checkout_delivery.sql'],
      );
      if (existing.rowCount) return false;
      const sql = readFileSync('migrations/' + file, 'utf8')
        .replace(/^BEGIN;\r?\n/, '').replace(/\r?\nCOMMIT;\s*$/, '');
      await client.query(sql);
      await client.query('INSERT INTO hyper_shop_migrations (name) VALUES ($1)', [file]);
      return true;
    });
    console.log((applied ? 'Applied ' : 'Already applied ') + 'migrations/' + file + '.');
  }
}

main().catch((error: unknown) => {
  console.error('Catalog migration failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
}).finally(closeDatabase);
