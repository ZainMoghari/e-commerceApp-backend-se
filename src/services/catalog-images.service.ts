import { createHash, randomUUID } from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import type { PoolClient } from 'pg';
import { database } from '../config/db';
import { ApiError } from '../middleware/error.middleware';
import { productImage } from '../utils/validation';
import { parseImage, verifyProductImage, type ImageContext } from './gemini.service';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function contextHash(context: ImageContext) {
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
  return digest(JSON.stringify([
    normalize(context.title), normalize(context.description),
    context.variantName === null ? null : normalize(context.variantName),
  ]));
}

export function parseImageUrls(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new ApiError(400, `Choose up to ${limit} images.`, 'INVALID_IMAGES');
  }
  const urls = value.map((item) => {
    const url = productImage(item);
    if (!url) throw new ApiError(400, 'Each image must have a URL.', 'INVALID_IMAGE');
    return url;
  });
  if (new Set(urls).size !== urls.length) {
    throw new ApiError(400, 'Each image can appear once per gallery.', 'DUPLICATE_IMAGE');
  }
  return urls;
}

export async function assertVerifiedImages(
  client: PoolClient,
  urls: string[],
  context: ImageContext,
  retained: string[] = [],
) {
  const added = urls.filter((url) => !retained.includes(url));
  if (!added.length) return;

  const result = await client.query(
    `SELECT image_url FROM catalog_image_verifications
     WHERE context_hash = $1 AND image_url = ANY($2::text[])`,
    [contextHash(context), added],
  );
  if (result.rowCount !== added.length) {
    const gallery = context.variantName ? `the "${context.variantName}" option` : 'the product';
    throw new ApiError(422, `Upload verified images for ${gallery} using its current details.`, 'IMAGE_NOT_VERIFIED');
  }
}

export async function verifyAndUploadImage(value: unknown, mimeType: unknown, context: ImageContext) {
  const bytes = parseImage(value, mimeType);
  const content = digest(bytes);
  const contextKey = contextHash(context);
  const { rows: [cached] } = await database().query<{ image_url: string }>(
    'SELECT image_url FROM catalog_image_verifications WHERE content_hash = $1 AND context_hash = $2',
    [content, contextKey],
  );
  if (cached) return { status: 'match' as const, url: cached.image_url };

  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    throw new ApiError(503, 'Image uploads are unavailable.', 'CLOUDINARY_NOT_CONFIGURED');
  }

  const base64 = bytes.toString('base64');
  const result = await verifyProductImage(base64, mimeType as string, context);
  if (result.status !== 'match') return result;

  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
  const assetId = 'products/verified/' + randomUUID();
  let url: string;
  try {
    const upload = await cloudinary.uploader.upload(`data:${mimeType};base64,${base64}`, {
      public_id: assetId, overwrite: false, resource_type: 'image', timeout: 8_000,
    });
    if (!upload.secure_url?.startsWith('https://')) throw new Error('Missing secure URL');
    url = upload.secure_url;
  } catch {
    throw new ApiError(502, 'Image storage is temporarily unavailable. Please try again.', 'IMAGE_UPLOAD_FAILED');
  }

  let saved: string | undefined;
  try {
    const { rows: [row] } = await database().query<{ image_url: string }>(
      `INSERT INTO catalog_image_verifications (content_hash, context_hash, image_url)
       VALUES ($1, $2, $3)
       ON CONFLICT (content_hash, context_hash) DO UPDATE
         SET image_url = catalog_image_verifications.image_url
       RETURNING image_url`,
      [content, contextKey, url],
    );
    saved = row.image_url;
  } finally {
    if (saved && saved !== url) {
      await cloudinary.uploader.destroy(assetId).catch(() => {
        console.error('Could not remove a duplicate catalog upload.');
      });
    }
  }
  return { ...result, url: saved };
}
