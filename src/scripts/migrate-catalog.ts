import { readFileSync } from 'node:fs';
import { closeDatabase, database } from '../config/db';

async function main() {
  const files = ['001_catalog.sql', '002_store_operations.sql'];
  const requested = process.argv[2];
  if (requested && !files.includes(requested)) throw new Error('Unknown migration.');
  for (const file of requested ? [requested] : files) {
    await database().query(readFileSync('migrations/' + file, 'utf8'));
    console.log('Applied migrations/' + file + '.');
  }
}

main().catch((error: unknown) => {
  console.error('Catalog migration failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
}).finally(closeDatabase);
