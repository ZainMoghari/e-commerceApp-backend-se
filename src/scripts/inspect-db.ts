import { closeDatabase, database } from '../config/db';

const tables = ['users', 'products', 'cart_items', 'orders', 'order_items', 'sessions'];

async function main() {
  const client = await database().connect();
  try {
    await client.query('BEGIN READ ONLY');
    const { rows: columns } = await client.query(
      `SELECT table_name, column_name, data_type, is_nullable, is_identity, column_default,
              character_maximum_length, numeric_precision, numeric_scale
       FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
       ORDER BY table_name, ordinal_position`,
      [tables],
    );
    const { rows: constraints } = await client.query(
      `SELECT t.relname AS table_name, c.conname AS name, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = current_schema() AND t.relname = ANY($1::text[])
       ORDER BY t.relname, c.conname`,
      [tables],
    );
    await client.query('COMMIT');
    console.table(columns);
    console.table(constraints);
    const missing = tables.filter((table) => !columns.some((column) => column.table_name === table));
    if (missing.length) {
      console.error(`Missing tables in the current schema: ${missing.join(', ')}`);
      process.exitCode = 1;
    }
  } finally {
    client.release(true);
  }
}

main().catch(() => {
  console.error('Schema inspection failed. Check the database configuration.');
  process.exitCode = 1;
}).finally(closeDatabase);

