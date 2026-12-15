import { readFileSync } from 'node:fs';
import { closeDatabase, database } from '../config/db';

async function main() {
  await database().query(readFileSync('migrations/001_catalog.sql', 'utf8'));
  console.log('Applied migrations/001_catalog.sql.');
}

main().catch((error: unknown) => {
  console.error('Catalog migration failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
}).finally(closeDatabase);
