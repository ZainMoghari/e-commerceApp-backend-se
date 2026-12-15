
import { Router } from 'express';
import { v2 as cloudinary } from 'cloudinary';

import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { verifyProductImage } from '../services/gemini.service';
import {
  bodyObject,
  id,
  integer,
  price,
  productImage,
  requiredText,
} from '../utils/validation';

export const productRoutes = Router();

const admin = authorize('admin');

const productFields =
  'id, title, subtitle, price, image, COALESCE(stock, 0) AS stock';

// Verify a product image with Gemini before uploading it to Cloudinary.
productRoutes.post(
  '/admin/products/verify-image',
  authenticate,
  admin,
  async (req, res) => {
    const body = bodyObject(req.body);

    if (typeof body.imageBase64 !== 'string') {
      throw new ApiError(
        400,
        'A product image is required.',
        'INVALID_IMAGE',
      );
    }

    if (typeof body.mimeType !== 'string') {
      throw new ApiError(
        400,
        'An image MIME type is required.',
        'INVALID_IMAGE_TYPE',
      );
    }

    const title = requiredText(
      body.title,
      'a product name',
      150,
    );

    const description = requiredText(
      body.description,
      'a description',
      5000,
    );

    const result = await verifyProductImage(
      body.imageBase64,
      body.mimeType,
      title,
      description,
    );

    res.json(result);
  },
);

// Generate a secure Cloudinary upload signature for admins.
productRoutes.post(
  '/admin/products/upload-signature',
  authenticate,
  admin,
  (req, res) => {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
      throw new ApiError(
        500,
        'Cloudinary is not configured.',
        'CLOUDINARY_NOT_CONFIGURED',
      );
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = 'products';
    const uploadPreset = 'ecommerce_products';

    const paramsToSign = {
      timestamp,
      folder,
      upload_preset: uploadPreset,
    };

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      apiSecret,
    );

    res.json({
      cloudName,
      apiKey,
      timestamp,
      folder,
      uploadPreset,
      signature,
    });
  },
);

productRoutes.get('/products', authenticate, async (req, res) => {
  const search = req.query.search ?? '';

  if (
    typeof search !== 'string' ||
    [...search].length > 200 ||
    search.includes('\0')
  ) {
    throw new ApiError(
      400,
      'Search must be text up to 200 characters.',
      'INVALID_SEARCH',
    );
  }

  const { rows } = await database().query(
    `SELECT ${productFields} FROM products
     WHERE $1 = '' OR strpos(lower(title), lower($1)) > 0
       OR strpos(lower(subtitle), lower($1)) > 0
     ORDER BY id`,
    [search.trim()],
  );

  res.json(rows);
});

productRoutes.post(
  '/admin/products',
  authenticate,
  admin,
  async (req, res) => {
    const body = bodyObject(req.body);

    const { rows: [product] } = await database().query(
      `INSERT INTO products
       (title, subtitle, price, image, stock, created_at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING ${productFields}`,
      [
        requiredText(body.title, 'a product name', 150),
        requiredText(body.subtitle, 'a description', 5000),
        price(body.price),
        body.image === undefined ? null : productImage(body.image),
        body.stock === undefined
          ? 0
          : integer(body.stock, 'stock', 0),
      ],
    );

    res.status(201).json(product);
  },
);

productRoutes.patch(
  '/admin/products/:id',
  authenticate,
  admin,
  async (req, res) => {
    const productId = id(req.params.id);
    const body = bodyObject(req.body);
    const hasImage = body.image !== undefined;

    if (
      body.title === undefined &&
      body.subtitle === undefined &&
      body.price === undefined &&
      body.stock === undefined &&
      !hasImage
    ) {
      throw new ApiError(
        422,
        'Provide at least one product field to update.',
        'INVALID_FIELD',
      );
    }

    const { rows: [product] } = await database().query(
      `UPDATE products SET
         title = COALESCE($2, title),
         subtitle = COALESCE($3, subtitle),
         price = COALESCE($4, price),
         stock = COALESCE($5, stock),
         image = CASE WHEN $6::boolean THEN $7::text ELSE image END
       WHERE id = $1
       RETURNING ${productFields}`,
      [
        productId,
        body.title === undefined
          ? null
          : requiredText(body.title, 'a product name', 150),
        body.subtitle === undefined
          ? null
          : requiredText(body.subtitle, 'a description', 5000),
        body.price === undefined
          ? null
          : price(body.price),
        body.stock === undefined
          ? null
          : integer(body.stock, 'stock', 0),
        hasImage,
        hasImage ? productImage(body.image) : null,
      ],
    );

    if (!product) {
      throw new ApiError(
        404,
        'Product not found.',
        'PRODUCT_NOT_FOUND',
      );
    }

    res.json(product);
  },
);

productRoutes.delete(
  '/admin/products/:id',
  authenticate,
  admin,
  async (req, res) => {
    const result = await database().query(
      'DELETE FROM products WHERE id = $1',
      [id(req.params.id)],
    );

    if (!result.rowCount) {
      throw new ApiError(
        404,
        'Product not found.',
        'PRODUCT_NOT_FOUND',
      );
    }

    res.status(204).end();
  },
);
