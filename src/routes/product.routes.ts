
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { PoolClient } from 'pg';

import { database, transaction } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError, errorCode } from '../middleware/error.middleware';
import { assertVerifiedImages, parseImageUrls, verifyAndUploadImage } from '../services/catalog-images.service';
import { catalogImage, mainImage, reviewEligibility, reviewSummary, salesToday, syncProductInventory } from '../utils/catalog';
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
  `p.id, p.title, p.subtitle, p.price, ${catalogImage} AS image, COALESCE(p.stock, 0) AS stock`;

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
  name: string | null;
  images: string[];
};

async function saveProduct<T>(work: (client: PoolClient) => Promise<T>) {
  try {
    return await transaction(work);
  } catch (error) {
    if (errorCode(error) === '23505') {
      throw new ApiError(409, 'That option name or SKU is already in use.', 'OPTION_CONFLICT');
    }
    throw error;
  }
}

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
  const names = new Set<string>();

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

    const name = variant.name == null ? null : requiredText(variant.name, 'an option name', 100);
    const images = variant.images === undefined ? [] : parseImageUrls(variant.images, 8);
    if (name && (!sku || variant.stock === undefined || !images.length)) {
      throw new ApiError(400, 'Every named option needs a SKU, stock quantity and at least one image.', 'OPTION_FIELDS_REQUIRED');
    }
    if (!name && images.length) {
      throw new ApiError(400, 'Enter an option name for variant image verification.', 'OPTION_NAME_REQUIRED');
    }
    if (name) {
      const key = name.toLowerCase();
      if (names.has(key)) {
        throw new ApiError(400, 'Option names must be unique.', 'DUPLICATE_OPTION_NAME');
      }
      names.add(key);
    }

    return {
      name,
      images,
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

async function readProduct(productId: number, userId: number, customer: boolean) {
  const { rows: [product] } = await database().query(
    `SELECT
       ${productFields},
       p.category_id AS "categoryId",
       ${mainImage} AS "mainImage",
       reviews.rating,
       COALESCE(reviews.count, 0) AS "reviewCount",
       COALESCE(sales.units, 0) AS "soldToday",
       (SELECT rating FROM product_reviews WHERE product_id = p.id AND user_id = $2) AS "myRating",
       (SELECT body FROM product_reviews WHERE product_id = p.id AND user_id = $2) AS "myReview",
       COALESCE((
         SELECT json_agg(json_build_object('rating', rating, 'body', body, 'updatedAt', updated_at)
                         ORDER BY updated_at DESC)
         FROM (SELECT rating, body, updated_at FROM product_reviews
               WHERE product_id = p.id ORDER BY updated_at DESC, user_id LIMIT 20) recent
       ), '[]'::json) AS "reviews",
       ($3::boolean AND ${reviewEligibility('p.id', '$2')}) AS "canReview",
       COALESCE((
         SELECT json_agg(
           json_build_object(
             'id', pi.id,
             'url', pi.image_url,
             'isPrimary', pi.is_primary,
             'sortOrder', pi.sort_order
           ) ORDER BY pi.is_primary DESC, pi.sort_order, pi.id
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
             'name', pv.name,
             'images', COALESCE((
               SELECT json_agg(json_build_object(
                 'url', vi.image_url, 'isPrimary', vi.sort_order = 0
               ) ORDER BY vi.sort_order)
               FROM variant_images vi WHERE vi.variant_id = pv.id
             ), '[]'::json),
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
     LEFT JOIN (${reviewSummary}) reviews ON reviews.product_id = p.id
     LEFT JOIN (${salesToday}) sales ON sales.product_id = p.id
     WHERE p.id = $1`,
    [productId, userId, customer],
  );

  return product;
}

// Upload the exact bytes Gemini approved.
productRoutes.post(
  '/admin/products/verify-image',
  authenticate,
  admin,
  rateLimit({
    windowMs: 60_000,
    limit: 60,
    keyGenerator: (_req, res) => String(res.locals.session.user.id),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { message: 'Too many image requests. Try again shortly.', code: 'IMAGE_RATE_LIMIT' },
  }),
  async (req, res) => {
    const body = bodyObject(req.body);
    const context = {
      title: requiredText(body.title, 'a product name', 150),
      description: requiredText(body.description, 'a description', 5000),
      variantName: body.variantName == null ? null : requiredText(body.variantName, 'an option name', 100),
    };
    res.json(await verifyAndUploadImage(body.imageBase64, body.mimeType, context));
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

  const categoryId = req.query.categoryId === undefined ? null : id(req.query.categoryId);

  const { rows } = await database().query(
    `SELECT ${productFields},
            p.category_id AS "categoryId", reviews.rating,
            COALESCE(reviews.count, 0) AS "reviewCount",
            COALESCE(sales.units, 0) AS "soldToday"
     FROM products p
     LEFT JOIN (${reviewSummary}) reviews ON reviews.product_id = p.id
     LEFT JOIN (${salesToday}) sales ON sales.product_id = p.id
     WHERE ($2::bigint IS NULL OR p.category_id = $2)
       AND ($1 = '' OR strpos(lower(p.title), lower($1)) > 0
         OR strpos(lower(p.subtitle), lower($1)) > 0)
     ORDER BY p.id`,
    [search.trim(), categoryId],
  );

  res.json(rows);
});

// Product details: return images, attributes and variants.
productRoutes.get('/products/:id', authenticate, async (req, res) => {
  const user = res.locals.session.user;
  const product = await readProduct(id(req.params.id), user.id, user.role === 'customer');

  if (!product) {
    throw new ApiError(
      404,
      'Product not found.',
      'PRODUCT_NOT_FOUND',
    );
  }

  res.json(product);
});

productRoutes.put('/products/:id/review', authenticate, authorize('customer'), async (req, res) => {
  const productId = id(req.params.id);
  const userId = res.locals.session.user.id;
  const input = bodyObject(req.body);
  const rating = integer(input.rating, 'rating', 1, 5);
  const comment = input.body == null || input.body === '' ? null : requiredText(input.body, 'a review', 1500);

  const result = await database().query(
    `INSERT INTO product_reviews (product_id, user_id, rating, body)
     SELECT $1, $2, $3, $4 WHERE ${reviewEligibility('$1', '$2')}
     ON CONFLICT (product_id, user_id) DO UPDATE
       SET rating = EXCLUDED.rating,
           body = CASE WHEN $5::boolean THEN EXCLUDED.body ELSE product_reviews.body END,
           updated_at = now()
     RETURNING rating, body`,
    [productId, userId, rating, comment, input.body !== undefined],
  );
  if (!result.rowCount) {
    throw new ApiError(403, 'You can rate this product after your order is completed.', 'PURCHASE_REQUIRED');
  }
  res.json(result.rows[0]);
});

async function saveVariantImages(client: PoolClient, variantId: string, images: string[]) {
  for (const [index, image] of images.entries()) {
    await client.query(
      'INSERT INTO variant_images (variant_id, image_url, sort_order) VALUES ($1, $2, $3)',
      [variantId, image, index],
    );
  }
}

async function appendVariants(
  client: PoolClient, productId: number, changes: Record<string, unknown>[], title: string, description: string,
) {
  if (!changes.length) return;
  const { rows: [current] } = await client.query<{ count: number; has_default: boolean }>(
    `SELECT count(*)::int AS count, COALESCE(bool_or(is_default), false) AS has_default
     FROM product_variants WHERE product_id = $1`, [productId],
  );
  if (current.count + changes.length > 200) {
    throw new ApiError(422, 'A product can have up to 200 options.', 'INVALID_VARIANTS');
  }
  const { rows } = await client.query<{
    id: string; name: string; input_type: 'text' | 'select'; affects_stock: boolean;
    is_required: boolean; options: Record<string, string>;
  }>(
    `SELECT pa.id, pa.name, pa.input_type, pa.affects_stock, pa.is_required,
       COALESCE(json_object_agg(ao.value, ao.id::text) FILTER (WHERE ao.id IS NOT NULL), '{}') AS options
     FROM product_attributes pa LEFT JOIN attribute_options ao ON ao.attribute_id = pa.id
     WHERE pa.product_id = $1 GROUP BY pa.id`, [productId],
  );
  const definitions = new Map(rows.map((row) => [row.name, {
    id: row.id, inputType: row.input_type, affectsStock: row.affects_stock,
    isRequired: row.is_required, optionIds: new Map(Object.entries(row.options)),
  }]));
  for (const [index, change] of changes.entries()) {
    const name = requiredText(change.name, 'an option name', 100);
    const sku = requiredText(change.sku, 'a SKU', 100);
    const images = parseImageUrls(change.images, 8);
    if (!images.length) throw new ApiError(400, 'Add at least one option image.', 'OPTION_FIELDS_REQUIRED');
    const stock = integer(change.stock, 'variant stock', 0);
    const amount = price(change.price);
    await assertVerifiedImages(client, images, { title, description, variantName: name });
    const { rows: [option] } = await client.query<{ id: string }>(
      `INSERT INTO product_variants (product_id, name, sku, price, stock, is_default, is_active, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, true, now()) RETURNING id`,
      [productId, name, sku, amount, stock, !current.has_default && index === 0],
    );
    await saveVariantImages(client, option.id, images);
    await insertVariantValues(client, productId, option.id,
      change.attributes === undefined ? {} : bodyObject(change.attributes), definitions);
  }
}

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

    const images = body.images === undefined
      ? legacyImage ? [legacyImage] : []
      : parseImageUrls(body.images, 20);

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

    const productId = await saveProduct(async (client) => {
      await assertVerifiedImages(client, images, { title, description: subtitle, variantName: null });
      for (const variant of variants) {
        await assertVerifiedImages(client, variant.images, { title, description: subtitle, variantName: variant.name });
      }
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

      const initialStock = variants.length || body.stock === undefined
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
                name: null,
                images: [],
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
           (product_id, sku, price, stock, is_default, is_active, name, created_at)
           VALUES ($1, $2, $3, $4, $5, true, $6, now())
           RETURNING id`,
          [
            createdProductId,
            variant.sku,
            variant.price,
            variant.stock,
            variant.isDefault,
            variant.name,
          ],
        );

        await saveVariantImages(client, createdVariant.id, variant.images);
        await insertVariantValues(
          client,
          createdProductId,
          String(createdVariant.id),
          variant.attributes,
          definitions,
        );
      }

      await syncProductInventory(client, createdProductId);

      return createdProductId;
    });

    // Fetch using the exact ID created by this transaction.
    const { rows: [created] } = await database().query(
      `SELECT ${productFields}
       FROM products p
       WHERE p.id = $1`,
      [productId],
    );

    res.status(201).json(created);
  },
);

type StoredVariant = {
  id: string;
  name: string | null;
  sku: string | null;
  stock: number;
  is_default: boolean;
  is_active: boolean;
  images: string[];
};

function sameLabel(first: string | null, second: string | null) {
  const normalize = (value: string | null) => value?.trim().replace(/\s+/g, ' ').toLowerCase();
  return normalize(first) === normalize(second);
}

async function updateVariants(
  client: PoolClient,
  productId: number,
  stored: StoredVariant[],
  changes: Record<string, unknown>[],
  title: string,
  subtitle: string,
  titleUnchanged: boolean,
) {
  const byId = new Map<string, Record<string, unknown>>();
  for (const change of changes.filter((item) => item.id !== undefined)) {
    const variantId = String(id(change.id));
    if (!stored.some((variant) => variant.id === variantId) || byId.has(variantId)) {
      throw new ApiError(400, 'Use each existing option ID at most once.', 'INVALID_VARIANT');
    }
    byId.set(variantId, change);
  }

  for (const current of stored) {
    const change = byId.get(current.id);
    if (!change && titleUnchanged) continue;
    const label = change?.name === undefined ? current.name : requiredText(change.name, 'an option name', 100);
    const sku = change?.sku === undefined ? current.sku : requiredText(change.sku, 'a SKU', 100);
    const images = change?.images === undefined ? current.images : parseImageUrls(change.images, 8);

    if (label && (!sku || !images.length)) {
      throw new ApiError(400, 'Every named option needs a SKU and at least one image.', 'OPTION_FIELDS_REQUIRED');
    }
    if (!label && images.length) {
      throw new ApiError(400, 'Enter an option name for variant image verification.', 'OPTION_NAME_REQUIRED');
    }

    await assertVerifiedImages(
      client, images, { title, description: subtitle, variantName: label },
      titleUnchanged && sameLabel(current.name, label) ? current.images : [],
    );
    if (!change) continue;
    const active = optionalBoolean(change.isActive, current.is_active);
    if (!active && current.is_default) {
      throw new ApiError(422, 'The default option must stay active.', 'DEFAULT_OPTION_REQUIRED');
    }
    if (change.stock !== undefined && change.expectedStock !== undefined &&
        integer(change.expectedStock, 'original stock', 0) !== current.stock) {
      throw new ApiError(409, 'Option stock changed. Reopen the product before editing stock.', 'STOCK_CHANGED');
    }

    await client.query(
      `UPDATE product_variants
       SET name = $3, sku = $4, price = COALESCE($5, price), stock = COALESCE($6, stock), is_active = $7
       WHERE product_id = $1 AND id = $2`,
      [
        productId, current.id, label, sku,
        change.price === undefined ? null : price(change.price),
        change.stock === undefined ? null : integer(change.stock, 'variant stock', 0),
        active,
      ],
    );
    if (change.images !== undefined) {
      await client.query('DELETE FROM variant_images WHERE variant_id = $1', [current.id]);
      await saveVariantImages(client, current.id, images);
    }
  }
}

// Update product fields and option edits without replacing variant records.
productRoutes.patch(
  '/admin/products/:id',
  authenticate,
  admin,
  async (req, res) => {
    const productId = id(req.params.id);
    const body = bodyObject(req.body);
    const hasCategory = body.categoryId !== undefined;
    const hasImages = body.images !== undefined || body.image !== undefined;
    const hasVariants = body.variants !== undefined;
    if (hasVariants && (!Array.isArray(body.variants) || body.variants.length > 200 ||
        body.stock !== undefined || body.price !== undefined)) {
      throw new ApiError(400, 'Use option updates or the default price and stock fields.', 'INVALID_VARIANTS');
    }
    if (body.title === undefined && body.subtitle === undefined && body.price === undefined &&
        body.stock === undefined && !hasImages && !hasCategory && !hasVariants) {
      throw new ApiError(422, 'Provide at least one product field to update.', 'INVALID_FIELD');
    }
    const changes = hasVariants ? (body.variants as unknown[]).map(bodyObject) : [];
    const category = body.categoryId == null ? null : id(body.categoryId);

    await saveProduct(async (client) => {
      // Checkout and cancellation lock option rows before product rows.
      const { rows: variants } = await client.query<StoredVariant>(
        `SELECT pv.id::text, pv.name, pv.sku, pv.stock, pv.is_default, pv.is_active, ARRAY(
           SELECT image_url FROM variant_images WHERE variant_id = pv.id ORDER BY sort_order
         ) AS images
         FROM product_variants pv WHERE pv.product_id = $1 ORDER BY pv.id FOR UPDATE OF pv`,
        [productId],
      );
      const { rows: [current] } = await client.query<{
        title: string; subtitle: string; image: string | null; images: string[];
      }>(
        `SELECT title, subtitle, image, ARRAY(
           SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC, sort_order, id
         ) AS images
         FROM products p WHERE p.id = $1 FOR NO KEY UPDATE`,
        [productId],
      );
      if (!current) throw new ApiError(404, 'Product not found.', 'PRODUCT_NOT_FOUND');
      if (category !== null) {
        const result = await client.query('SELECT id FROM categories WHERE id = $1', [category]);
        if (!result.rowCount) throw new ApiError(400, 'Category not found.', 'CATEGORY_NOT_FOUND');
      }

      const title = body.title === undefined ? current.title : requiredText(body.title, 'a product name', 150);
      const subtitle = body.subtitle === undefined ? current.subtitle : requiredText(body.subtitle, 'a description', 5000);
      const titleUnchanged = sameLabel(current.title, title);
      const retained = [...new Set([...(current.image ? [current.image] : []), ...current.images])];
      const cover = body.image === undefined ? undefined : productImage(body.image);
      const images = body.images !== undefined ? parseImageUrls(body.images, 20)
        : cover === undefined ? retained
        : cover === null ? retained.filter((image) => image !== current.image)
        : [cover, ...retained.filter((image) => image !== cover)];

      await assertVerifiedImages(
        client, images, { title, description: subtitle, variantName: null },
        titleUnchanged ? retained : [],
      );

      const defaultVariant = variants.find((variant) => variant.is_default);
      if (defaultVariant && (body.price !== undefined || body.stock !== undefined)) {
        changes.push({
          id: defaultVariant.id, price: body.price, stock: body.stock, expectedStock: body.expectedStock,
        });
      }
      await updateVariants(client, productId, variants, changes, title, subtitle, titleUnchanged);
      await appendVariants(client, productId, changes.filter((change) => change.id === undefined), title, subtitle);

      await client.query(
        `UPDATE products SET title = $2, subtitle = $3,
         image = CASE WHEN $4::boolean THEN $5::text ELSE image END,
         category_id = CASE WHEN $6::boolean THEN $7::bigint ELSE category_id END
         WHERE id = $1`,
        [productId, title, subtitle, hasImages, images[0] ?? null, hasCategory, category],
      );
      if (hasImages) {
        await client.query('DELETE FROM product_images WHERE product_id = $1', [productId]);
        for (const [index, image] of images.entries()) {
          await client.query(
            `INSERT INTO product_images (product_id, image_url, is_primary, sort_order, created_at)
             VALUES ($1, $2, $3, $4, now())`,
            [productId, image, index === 0, index],
          );
        }
      }
      await syncProductInventory(client, productId);
    });

    const { rows: [updated] } = await database().query(
      `SELECT ${productFields} FROM products p WHERE p.id = $1`,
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
