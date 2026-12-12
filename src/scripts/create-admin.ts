import { closeDatabase } from '../config/db';
import { ApiError } from '../middleware/error.middleware';
import { createAccount } from '../utils/accounts';
import { emailAddress, password, requiredText } from '../utils/validation';

async function main() {
  const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_NAME || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new ApiError(400, 'Set ADMIN_NAME, ADMIN_EMAIL and ADMIN_PASSWORD.', 'ADMIN_SETUP');
  }
  const user = await createAccount(
    requiredText(ADMIN_NAME, 'a name', 100), emailAddress(ADMIN_EMAIL),
    password(ADMIN_PASSWORD, true), null, 'admin',
  );
  console.log(`Administrator created with ID ${user.id}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof ApiError ? error.message : 'Administrator creation failed. Check the database configuration.');
  process.exitCode = 1;
}).finally(closeDatabase);

