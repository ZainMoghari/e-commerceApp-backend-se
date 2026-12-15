
import { Router } from 'express';
import { v2 as cloudinary } from 'cloudinary';

import { database, transaction } from '../config/db';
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

type AttributeInput = {
  name: string;
  inputType: 'text' | 'select';
  affectsStock: boolean;
  isRequired: boolean;
  options: string[];
};

type VariantInput = {
  sku: string | null;
  price: number | string;
  stock: number;
  isDefault: boolean;
  attributes: Record<string, unknown>;
};

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;

  if (typeof value !== 'boolean') {
    throw new ApiError(400, 'A boolean value is required.', 'INVALID_FIELD');
  }

  return value;
}

function parseAttributes(value: unknown): AttributeInput[] {
  if (value === undefined) return [];

  if (!Array.isArray(value) || value.length > 30) {
    throw new ApiError(400, 'Invalid product attributes.', 'INVALID_ATTRIBUTES');
  }

  const names = new Set<string>();

  return value.map((item) => {
    const attribute = bodyObject(item);
    const name = requiredText(attribute.name, 'an attribute name', 80);

    if (names.has(name.toLowerCase())) {
      throw new ApiError(
        400,
        'Attribute names must be unique.',
        'DUPLICATE_ATTRIBUTE',
      );
    }

    names.add(name.toLowerCase());

    if (
      attribute.inputType !== 'text' &&
      attribute.inputType !== 'select'
    ) {
      throw new ApiError(
        400,
        'Attribute type must be text or select.',
        'INVALID_ATTRIBUTE_TYPE',
      );
    }

    let options: string[] = [];

    if (attribute.options !== undefined) {
      if (!Array.isArray(attribute.options) || attribute.options.length > 100) {
        throw new ApiError(
          400,
          'Invalid attribute options.',
          'INVALID_OPTIONS',
        );
      }

      options = attribute.options.map((option) =>
        requiredText(option, 'an option', 100),
      );

      if (
        new Set(options.map((option) => option.toLowerCase())).size !==
        options.length
      ) {
        throw new ApiError(
          400,
          'Attribute options must be unique.',
          'DUPLICATE_OPTION',
        );
      }
    }

    if (attribute.inputType === 'select' && options.length === 0) {
      throw new ApiError(
        400,
        'Select attributes require at least one option.',
        'OPTIONS_REQUIRED',
      );
    }

    if (attribute.inputType === 'text' && options.length > 0) {
      throw new ApiError(
        400,
        'Text attributes cannot have predefined options.',
        'INVALID_OPTIONS',
      );
    }

    return {
      name,
      inputType: attribute.inputType,
      affectsStock: optionalBoolean(attribute.affectsStock, false),
      isRequired: optionalBoolean(attribute.isRequired, false),
      options,
    };
  });
}

function parseVariants(
  value: unknown,
  sharedPrice: number | string,
): VariantInput[] {
  if (value === undefined) return [];

  if (!Array.isArray(value) || value.length > 200 || value.length === 0) {
    throw new ApiError(
      400,
      'Invalid product variants.',
      'INVALID_VARIANTS',
    );
  }

  let defaultCount = 0;

  const variants = value.map((item) => {
    const variant = bodyObject(item);
    const isDefault = optionalBoolean(variant.isDefault, false);

    if (isDefault) defaultCount++;

    const sku =
      variant.sku === undefined || variant.sku === null
        ? null
        : requiredText(variant.sku, 'a SKU', 100);

    const attributes =
      variant.attributes === undefined
        ? {}
        : bodyObject(variant.attributes);

    return {
      sku,
      price:
        variant.price === undefined
          ? sharedPrice
          : price(variant.price),
      stock:
        variant.stock === undefined
          ? 0
          : integer(variant.stock, 'variant stock', 0),
      isDefault,
      attributes,
    };
  });

  if (defaultCount !== 1) {
    throw new ApiError(
      400,
      'Exactly one variant must be the default variant.',
      'INVALID_DEFAULT_VARIANT',
    );
  }

  return variants;
}

async function insertProductAttributes(
  client: import('pg').PoolClient,
  productId: number,
  attributes: AttributeInput[],
) {
  const definitions = new Map<
    string,
    {
      id: string;
      inputType: 'text' | 'select';
      affectsStock: boolean;
      isRequired: boolean;
      optionIds: Map<string, string>;
    }
  >();

  for (let index = 0; index < attributes.length; index++) {
    const attribute = attributes[index];

    const { rows: [created] } = await client.query(
      `INSERT INTO product_attributes
       (product_id, name, input_type, affects_stock, is_required, sort_order, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       RETURNING id`,
      [
        productId,
        attribute.name,
        attribute.inputType,
        attribute.affectsStock,
        attribute.isRequired,
        index,
      ],
    );

    const optionIds = new Map<string, string>();

    for (
      let optionIndex = 0;
      optionIndex < attribute.options.length;
      optionIndex++
    ) {
      const { rows: [createdOption] } = await client.query(
        `INSERT INTO attribute_options
         (attribute_id, value, sort_order, created_at)
         VALUES ($1, $2, $3, now())
         RETURNING id`,
        [
          created.id,
          attribute.options[optionIndex],
          optionIndex,
        ],
      );

      optionIds.set(
        attribute.options[optionIndex],
        String(createdOption.id),
      );
    }

    definitions.set(attribute.name, {
      id: String(created.id),
      inputType: attribute.inputType,
      affectsStock: attribute.affectsStock,
      isRequired: attribute.isRequired,
      optionIds,
    });
  }

  return definitions;
}

async function insertVariantValues(
  client: import('pg').PoolClient,
  productId: number,
  variantId: string,
  values: Record<string, unknown>,
  definitions: Map<
    string,
    {
      id: string;
      inputType: 'text' | 'select';
      affectsStock: boolean;
      isRequired: boolean;
      optionIds: Map<string, string>;
    }
  >,
) {
  // Validate all supplied variant attributes first.
  for (const name of Object.keys(values)) {
    const definition = definitions.get(name);

    if (!definition) {
      throw new ApiError(
        400,
        `Unknown variant attribute: ${name}.`,
        'UNKNOWN_ATTRIBUTE',
      );
    }

    if (!definition.affectsStock) {
      throw new ApiError(
        400,
        `The attribute ${name} does not affect stock and must be selected by the customer.`,
        'INVALID_VARIANT_ATTRIBUTE',
      );
    }
  }

  // Save only attributes that affect stock.
  for (const [name, definition] of definitions) {
    if (!definition.affectsStock) continue;

    const value = values[name];

    if (value === undefined || value === null || value === '') {
      if (definition.isRequired) {
        throw new ApiError(
          400,
          `Variant is missing the required attribute: ${name}.`,
          'MISSING_VARIANT_ATTRIBUTE',
        );
      }

      continue;
    }

    if (definition.inputType === 'select') {
      if (typeof value !== 'string') {
        throw new ApiError(
          400,
          `Invalid value for ${name}.`,
          'INVALID_ATTRIBUTE_VALUE',
        );
      }

      const optionId = definition.optionIds.get(value);

      if (!optionId) {
        throw new ApiError(
          400,
          `The selected option for ${name} is not available.`,
          'INVALID_ATTRIBUTE_OPTION',
        );
      }

      await client.query(
        `INSERT INTO variant_attribute_values
         (variant_id, attribute_id, option_id, custom_value, product_id, created_at)
         VALUES ($1, $2, $3, NULL, $4, now())`,
        [variantId, definition.id, optionId, productId],
      );
    } else {
      if (
        typeof value !== 'string' ||
        value.trim().length === 0 ||
        value.length > 500
      ) {
        throw new ApiError(
          400,
          `Invalid text value for ${name}.`,
          'INVALID_ATTRIBUTE_VALUE',
        );
      }

      await client.query(
        `INSERT INTO variant_attribute_values
         (variant_id, attribute_id, option_id, custom_value, product_id, created_at)
         VALUES ($1, $2, NULL, $3, $4, now())`,
        [variantId, definition.id, value.trim(), productId],
      );
    }
  }
}

async function readProduct(productId: number) {
  const { rows: [product] } = await database().query(
    `SELECT
       ${productFields},
       p.category_id AS "categoryId",
       COALESCE((
         SELECT json_agg(
           json_build_object(
             'id', pi.id,
             'url', pi.image_url,
             'isPrimary', pi.is_primary,
             'sortOrder', pi.sort_order
           ) ORDER BY pi.sort_order, pi.id
         )
         FROM product_images pi
         WHERE pi.product_id = p.id
       ), '[]'::json) AS images,
       COALESCE((
         SELECT json_agg(
           json_build_object(
             'id', pa.id,
             'name', pa.name,
             'inputType', pa.input_type,
             'affectsStock', pa.affects_stock,
             'isRequired', pa.is_required,
             'options', COALESCE((
               SELECT json_agg(
                 json_build_object('id', ao.id, 'value', ao.value)
                 ORDER BY ao.sort_order, ao.id
               )
               FROM attribute_options ao
               WHERE ao.attribute_id = pa.id
             ), '[]'::json)
           ) ORDER BY pa.sort_order, pa.id
         )
         FROM product_attributes pa
         WHERE pa.product_id = p.id
       ), '[]'::json) AS attributes,
       COALESCE((
         SELECT json_agg(
           json_build_object(
             'id', pv.id,
             'sku', pv.sku,
             'price', to_char(pv.price, 'FM999999999990.00'),
             'stock', pv.stock,
             'isDefault', pv.is_default,
             'isActive', pv.is_active,
             'attributes', COALESCE((
               SELECT json_object_agg(
                 pa.name,
                 COALESCE(ao.value, vav.custom_value)
               )
               FROM variant_attribute_values vav
               JOIN product_attributes pa ON pa.id = vav.attribute_id
               LEFT JOIN attribute_options ao ON ao.id = vav.option_id
               WHERE vav.variant_id = pv.id
             ), '{}'::json)
           ) ORDER BY pv.id
         )
         FROM product_variants pv
         WHERE pv.product_id = p.id
       ), '[]'::json) AS variants
     FROM products p
     WHERE p.id = $1`,
    [productId],
  );

  return product;
}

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

    const title = requiredText(body.title, 'a product name', 150);
    const description = requiredText(body.description, 'a description', 5000);

    const result = await verifyProductImage(
      body.imageBase64,
      body.mimeType,
      title,
      description,
    );

    res.json(result);
  },
);

// Secure Cloudinary upload signature.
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

    const signature = cloudinary.utils.api_sign_request(
      {
        timestamp,
        folder,
        upload_preset: uploadPreset,
      },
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

// Categories
productRoutes.get('/categories', authenticate, async (_req, res) => {
  const { rows } = await database().query(
    `SELECT id, name, created_at AS "createdAt"
     FROM categories
     ORDER BY name`,
  );

  res.json(rows);
});

productRoutes.post(
  '/admin/categories',
  authenticate,
  admin,
  async (req, res) => {
    const body = bodyObject(req.body);
    const name = requiredText(body.name, 'a category name', 100);

    const { rows: [category] } = await database().query(
      `INSERT INTO categories (name, created_at)
       VALUES ($1, now())
       ON CONFLICT (name) DO NOTHING
       RETURNING id, name, created_at AS "createdAt"`,
      [name],
    );

    if (!category) {
      throw new ApiError(
        409,
        'This category already exists.',
        'CATEGORY_EXISTS',
      );
    }

    res.status(201).json(category);
  },
);

// Product list: preserve the original Flutter response shape.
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
    `SELECT ${productFields}
     FROM products
     WHERE $1 = '' OR strpos(lower(title), lower($1)) > 0
       OR strpos(lower(subtitle), lower($1)) > 0
     ORDER BY id`,
    [search.trim()],
  );

  res.json(rows);
});

// Product details: return images, attributes and variants.
productRoutes.get('/products/:id', authenticate, async (req, res) => {
  const product = await readProduct(id(req.params.id));

  if (!product) {
    throw new ApiError(
      404,
      'Product not found.',
      'PRODUCT_NOT_FOUND',
    );
  }

  res.json(product);
});

// Create product and all its configurations atomically.
productRoutes.post(
  '/admin/products',
  authenticate,
  admin,
  async (req, res) => {
    const body = bodyObject(req.body);

    const title = requiredText(body.title, 'a product name', 150);
    const subtitle = requiredText(body.subtitle, 'a description', 5000);
    const basePrice = price(body.price);

    const categoryId =
      body.categoryId === undefined || body.categoryId === null
        ? null
        : id(body.categoryId);

    const legacyImage =
      body.image === undefined || body.image === null
        ? null
        : productImage(body.image);

    const images =
      body.images === undefined
        ? (legacyImage ? [legacyImage] : [])
        : (() => {
            if (!Array.isArray(body.images) || body.images.length > 20) {
              throw new ApiError(
                400,
                'A product can have up to 20 images.',
                'INVALID_IMAGES',
              );
            }

            return body.images.map((image) => productImage(image));
          })();

    const attributes = parseAttributes(body.attributes);
    const priceMode = body.priceMode ?? 'shared';

    if (priceMode !== 'shared' && priceMode !== 'perVariant') {
      throw new ApiError(
        400,
        'Price mode must be shared or perVariant.',
        'INVALID_PRICE_MODE',
      );
    }

    const variants = parseVariants(body.variants, basePrice);
    const stockAttributes = attributes.filter(
      (attribute) => attribute.affectsStock,
    );

    if (stockAttributes.length > 0 && variants.length === 0) {
      throw new ApiError(
        400,
        'Create at least one variant for attributes that affect stock.',
        'VARIANTS_REQUIRED',
      );
    }

    if (priceMode === 'shared') {
      for (const variant of variants) {
        variant.price = basePrice;
      }
    }

    // Keep the exact ID returned by the transaction.
    const productId = await transaction(async (client) => {
      if (categoryId !== null) {
        const category = await client.query(
          'SELECT id FROM categories WHERE id = $1',
          [categoryId],
        );

        if (!category.rowCount) {
          throw new ApiError(
            400,
            'Category not found.',
            'CATEGORY_NOT_FOUND',
          );
        }
      }

      const initialStock =
        variants.length > 0
          ? variants.reduce((total, variant) => total + variant.stock, 0)
          : body.stock === undefined
            ? 0
            : integer(body.stock, 'stock', 0);

      const { rows: [createdProduct] } = await client.query(
        `INSERT INTO products
         (title, subtitle, price, image, stock, category_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         RETURNING id`,
        [
          title,
          subtitle,
          basePrice,
          images[0] ?? null,
          initialStock,
          categoryId,
        ],
      );

      const createdProductId = Number(createdProduct.id);

      // Save all product images.
      for (let index = 0; index < images.length; index++) {
        await client.query(
          `INSERT INTO product_images
           (product_id, image_url, is_primary, sort_order, created_at)
           VALUES ($1, $2, $3, $4, now())`,
          [
            createdProductId,
            images[index],
            index === 0,
            index,
          ],
        );
      }

      // Save product attribute definitions and options.
      const definitions = await insertProductAttributes(
        client,
        createdProductId,
        attributes,
      );

      // Create a default variant when no variants were provided.
      const finalVariants: VariantInput[] =
        variants.length > 0
          ? variants
          : [
              {
                sku: null,
                price: basePrice,
                stock:
                  body.stock === undefined
                    ? 0
                    : integer(body.stock, 'stock', 0),
                isDefault: true,
                attributes: {},
              },
            ];

      // Save every variant and its stock-related attributes.
      for (const variant of finalVariants) {
        const { rows: [createdVariant] } = await client.query(
          `INSERT INTO product_variants
           (product_id, sku, price, stock, is_default, is_active, created_at)
           VALUES ($1, $2, $3, $4, $5, true, now())
           RETURNING id`,
          [
            createdProductId,
            variant.sku,
            variant.price,
            variant.stock,
            variant.isDefault,
          ],
        );

        await insertVariantValues(
          client,
          createdProductId,
          String(createdVariant.id),
          variant.attributes,
          definitions,
        );
      }

      const defaultVariant = finalVariants.find(
        (variant) => variant.isDefault,
      )!;

      // Keep the legacy product price and stock synchronized.
      await client.query(
        `UPDATE products
         SET price = $2,
             stock = (
               SELECT COALESCE(SUM(stock), 0)
               FROM product_variants
               WHERE product_id = $1
             )
         WHERE id = $1`,
        [createdProductId, defaultVariant.price],
      );

      return createdProductId;
    });

    // Fetch using the exact ID created by this transaction.
    const { rows: [created] } = await database().query(
      `SELECT ${productFields}
       FROM products
       WHERE id = $1`,
      [productId],
    );

    res.status(201).json(created);
  },
);

// Update product fields while retaining old API response.
productRoutes.patch(
  '/admin/products/:id',
  authenticate,
  admin,
  async (req, res) => {
    const productId = id(req.params.id);
    const body = bodyObject(req.body);

    const hasImage = body.image !== undefined;
    const hasCategory = body.categoryId !== undefined;

    if (
      body.title === undefined &&
      body.subtitle === undefined &&
      body.price === undefined &&
      body.stock === undefined &&
      !hasImage &&
      !hasCategory
    ) {
      throw new ApiError(
        422,
        'Provide at least one product field to update.',
        'INVALID_FIELD',
      );
    }

    await transaction(async (client) => {
      const existing = await client.query(
        'SELECT id FROM products WHERE id = $1 FOR UPDATE',
        [productId],
      );

      if (!existing.rowCount) {
        throw new ApiError(
          404,
          'Product not found.',
          'PRODUCT_NOT_FOUND',
        );
      }

      const categoryId =
        body.categoryId === null
          ? null
          : hasCategory
            ? id(body.categoryId)
            : undefined;

      if (categoryId !== undefined && categoryId !== null) {
        const category = await client.query(
          'SELECT id FROM categories WHERE id = $1',
          [categoryId],
        );

        if (!category.rowCount) {
          throw new ApiError(
            400,
            'Category not found.',
            'CATEGORY_NOT_FOUND',
          );
        }
      }

      const newPrice =
        body.price === undefined ? null : price(body.price);

      await client.query(
        `UPDATE products SET
           title = COALESCE($2, title),
           subtitle = COALESCE($3, subtitle),
           price = COALESCE($4, price),
           image = CASE WHEN $5::boolean THEN $6::text ELSE image END,
           category_id = CASE WHEN $7::boolean THEN $8::bigint ELSE category_id END
         WHERE id = $1`,
        [
          productId,
          body.title === undefined
            ? null
            : requiredText(body.title, 'a product name', 150),
          body.subtitle === undefined
            ? null
            : requiredText(body.subtitle, 'a description', 5000),
          newPrice,
          hasImage,
          hasImage ? productImage(body.image) : null,
          hasCategory,
          categoryId ?? null,
        ],
      );

      if (newPrice !== null) {
        await client.query(
          `UPDATE product_variants
           SET price = $2
           WHERE product_id = $1 AND is_default = true`,
          [productId, newPrice],
        );
      }

      if (body.stock !== undefined) {
        await client.query(
          `UPDATE product_variants
           SET stock = $2
           WHERE product_id = $1 AND is_default = true`,
          [productId, integer(body.stock, 'stock', 0)],
        );
      }

      if (hasImage) {
        const image = productImage(body.image);

        await client.query(
          `UPDATE product_images
           SET is_primary = false
           WHERE product_id = $1 AND is_primary = true`,
          [productId],
        );

        const existingImage = await client.query(
          `SELECT id
           FROM product_images
           WHERE product_id = $1 AND image_url = $2
           LIMIT 1`,
          [productId, image],
        );

        if (existingImage.rowCount) {
          await client.query(
            'UPDATE product_images SET is_primary = true WHERE id = $1',
            [existingImage.rows[0].id],
          );
        } else {
          await client.query(
            `INSERT INTO product_images
             (product_id, image_url, is_primary, sort_order, created_at)
             VALUES ($1, $2, true, 0, now())`,
            [productId, image],
          );
        }
      }

      await client.query(
        `UPDATE products
         SET stock = (
           SELECT COALESCE(SUM(stock), 0)
           FROM product_variants
           WHERE product_id = $1
         )
         WHERE id = $1`,
        [productId],
      );
    });

    const { rows: [updated] } = await database().query(
      `SELECT ${productFields}
       FROM products
       WHERE id = $1`,
      [productId],
    );

    res.json(updated);
  },
);

// Preserve historical order items before deleting a product.
productRoutes.delete(
  '/admin/products/:id',
  authenticate,
  admin,
  async (req, res) => {
    const productId = id(req.params.id);

    await transaction(async (client) => {
      const existing = await client.query(
        'SELECT id FROM products WHERE id = $1 FOR UPDATE',
        [productId],
      );

      if (!existing.rowCount) {
        throw new ApiError(
          404,
          'Product not found.',
          'PRODUCT_NOT_FOUND',
        );
      }

      await client.query(
        `UPDATE order_items
         SET variant_id = NULL
         WHERE variant_id IN (
           SELECT id
           FROM product_variants
           WHERE product_id = $1
         )`,
        [productId],
      );

      await client.query(
        'DELETE FROM cart_items WHERE product_id = $1',
        [productId],
      );

      await client.query(
        'DELETE FROM product_images WHERE product_id = $1',
        [productId],
      );

      await client.query(
        'DELETE FROM variant_attribute_values WHERE product_id = $1',
        [productId],
      );

      await client.query(
        'DELETE FROM product_variants WHERE product_id = $1',
        [productId],
      );

      await client.query(
        'DELETE FROM product_attributes WHERE product_id = $1',
        [productId],
      );

      await client.query(
        'DELETE FROM products WHERE id = $1',
        [productId],
      );
    });

    res.status(204).end();
  },
);
