import { ApiError } from '../middleware/error.middleware';

const maxInteger = 2_147_483_647;

export function bodyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'Send a JSON object as the request body.', 'INVALID_BODY');
  }
  return value as Record<string, unknown>;
}

export function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      [...value.trim()].length > maxLength) {
    throw new ApiError(422, `Enter ${field} with up to ${maxLength} characters.`, 'INVALID_FIELD');
  }
  return value.trim();
}

export function emailAddress(value: unknown): string {
  const email = requiredText(value, 'an email address', 255).toLowerCase();
  if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(422, 'Enter a valid email address.', 'INVALID_EMAIL');
  }
  return email;
}

export function password(value: unknown, registration = false): string {
  if (typeof value !== 'string' || value.length < (registration ? 6 : 1) ||
      Buffer.byteLength(value, 'utf8') > 72 || value.includes('\0')) {
    throw new ApiError(422, 'Use a password from 6 characters up to 72 UTF-8 bytes.', 'INVALID_PASSWORD');
  }
  return value;
}

export function address(value: unknown): string {
  return requiredText(value, 'a delivery address', 1000);
}

export function phoneNumber(value: unknown): string | null {
  if (value == null || value === '') return null;
  const phone = requiredText(value, 'a contact number', 30);
  if (!/^\+?[\d ()-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) {
    throw new ApiError(422, 'Enter a valid contact number.', 'INVALID_PHONE');
  }
  return phone;
}

export function integer(value: unknown, field: string, min: number, max = maxInteger): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ApiError(422, `Enter a whole number for ${field} between ${min} and ${max}.`,
      'INVALID_FIELD');
  }
  return value;
}

export function id(value: unknown): number {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 1 || parsed > maxInteger) {
    throw new ApiError(400, 'Enter a valid ID.', 'INVALID_ID');
  }
  return parsed;
}

export function price(value: unknown): string {
  const amount = typeof value === 'number' ? String(value) : value;
  if (typeof amount !== 'string' || !/^\d{1,8}(\.\d{1,2})?$/.test(amount)) {
    throw new ApiError(422, 'Enter a price from 0 to 99999999.99 with at most two decimal places.',
      'INVALID_PRICE');
  }
  return amount;
}

export function productImage(value: unknown): string | null {
  if (value === null) return null;
  const image = requiredText(value, 'an image path or URL', 2000);
  if (image.startsWith('images/')) return image;
  const url = URL.canParse(image) ? new URL(image) : null;
  if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return image;
  throw new ApiError(422, 'Enter an images/ asset path or an HTTP(S) image URL.', 'INVALID_IMAGE');
}

