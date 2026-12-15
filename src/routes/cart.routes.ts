
import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';

import { database } from '../config/db';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { ApiError } from '../middleware/error.middleware';
import { outOfStock, withLockedCart } from '../utils/cart';
import { cents, decimal } from '../utils/money';
import { bodyObject, id, integer } from '../utils/validation';
import { catalogImage, variantImage } from '../utils/catalog';
import { readStore, storeTaxRates } from './store.routes';

export const cartRoutes = Router();

cartRoutes.use(authenticate, authorize('customer'));

interface CartRow {
  id: number;
  title: string;
  subtitle: string;
  price: string;
  image: string | null;
  stock: number;
  variantId: number;
  variantAttributes: Record<string, string>;
  selectedAttributes: Record<string, string>;
  quantity: number;
}

interface VariantRow {
  id: number;
  product_id: number;
  price: string;
  stock: number;
}

interface ExistingCartItem {
  quantity: number;
  selected_attributes: Record<string, string>;
}

interface ProductAttributeRow {
  id: number;
  name: string;
  input_type: 'text' | 'select';
  is_required: boolean;
  sort_order: number;
}

interface AttributeOptionRow {
  attribute_id: number;
  value: string;
}

async function readCart(client: Pool | PoolClient, userId: number) {
  const { rows } = await client.query<CartRow>(
    `SELECT
       p.id,
       p.title,
       p.subtitle,
       pv.price,
       COALESCE(${variantImage}, ${catalogImage}) AS image,
       CASE WHEN pv.is_active THEN pv.stock ELSE 0 END AS stock,
       pv.id AS "variantId",
       COALESCE((
         SELECT json_object_agg(
           pa.name,
           COALESCE(ao.value, vav.custom_value)
         )
         FROM variant_attribute_values vav
         JOIN product_attributes pa
           ON pa.id = vav.attribute_id
         LEFT JOIN attribute_options ao
           ON ao.id = vav.option_id
         WHERE vav.variant_id = pv.id
       ), '{}'::json)::jsonb ||
         CASE WHEN pv.name IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('Option', pv.name) END
         AS "variantAttributes",
       COALESCE(c.selected_attributes, '{}'::jsonb)
         AS "selectedAttributes",
       c.quantity
     FROM cart_items c
     JOIN products p
       ON p.id = c.product_id
     JOIN product_variants pv
       ON pv.id = c.variant_id
      AND pv.product_id = c.product_id
     WHERE c.user_id = $1
     ORDER BY p.id, pv.id`,
    [userId],
  );

  let total = 0n;
  let totalItems = 0;

  const items = rows.map(
    ({
      quantity,
      variantId,
      variantAttributes,
      selectedAttributes,
      ...product
    }) => {
      totalItems += quantity;
      total += cents(product.price) * BigInt(quantity);

      return {
        product,
        variantId,
        variantAttributes,
        selectedAttributes,
        quantity,
      };
    },
  );

  const store = await readStore(client);
  return {
    items,
    totalItems,
    total: decimal(total),
    deliveryFee: store.deliveryFee,
    taxRates: storeTaxRates(store),
  };
}

cartRoutes.get('/recommendations', async (_req, res) => {
  const { rows } = await database().query(
    `SELECT p.id, p.title, p.subtitle, p.price, p.stock, ${catalogImage} AS image,
       (SELECT min(v.id)::text FROM product_variants v
        WHERE v.product_id = p.id AND v.is_active
        HAVING count(*) = 1 AND bool_and(v.is_default AND v.stock > 0)
          AND NOT EXISTS (SELECT 1 FROM product_attributes pa
            WHERE pa.product_id = p.id AND pa.is_required AND NOT pa.affects_stock)) AS "quickAddVariantId"
     FROM products p
     WHERE EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.is_active AND v.stock > 0)
       AND NOT EXISTS (SELECT 1 FROM cart_items ci WHERE ci.user_id = $1 AND ci.product_id = p.id)
     ORDER BY EXISTS (SELECT 1 FROM cart_items ci JOIN products selected ON selected.id = ci.product_id
                       WHERE ci.user_id = $1 AND selected.category_id = p.category_id) DESC,
              p.id LIMIT 6`,
    [res.locals.session.user.id],
  );
  res.json(rows);
});

async function resolveVariant(
  client: PoolClient,
  selector: { productId?: number; variantId?: number },
): Promise<VariantRow> {
  let result;

  if (selector.variantId !== undefined) {
    result = await client.query<VariantRow>(
      `SELECT pv.id, pv.product_id, pv.price, pv.stock
       FROM product_variants pv
       WHERE pv.id = $1
         AND pv.is_active = true
       FOR UPDATE OF pv`,
      [selector.variantId],
    );
  } else if (selector.productId !== undefined) {
    result = await client.query<VariantRow>(
      `SELECT pv.id, pv.product_id, pv.price, pv.stock
       FROM product_variants pv
       WHERE pv.product_id = $1
         AND pv.is_default = true
         AND pv.is_active = true
       FOR UPDATE OF pv`,
      [selector.productId],
    );
  } else {
    throw new ApiError(
      400,
      'A product or variant ID is required.',
      'INVALID_CART_ITEM',
    );
  }

  const variant = result.rows[0];

  if (!variant) {
    if (selector.productId !== undefined) {
      const product = await client.query(
        'SELECT id FROM products WHERE id = $1',
        [selector.productId],
      );

      if (!product.rowCount) {
        throw new ApiError(
          404,
          'Product not found.',
          'PRODUCT_NOT_FOUND',
        );
      }

      throw new ApiError(
        404,
        'The default variant for this product was not found.',
        'VARIANT_NOT_FOUND',
      );
    }

    throw new ApiError(
      404,
      'Product variant not found.',
      'VARIANT_NOT_FOUND',
    );
  }

  return variant;
}

function parseSelectedAttributes(value: unknown): Record<string, string> {
  if (value === undefined) {
    return {};
  }

  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new ApiError(
      400,
      'selectedAttributes must be an object.',
      'INVALID_ATTRIBUTES',
    );
  }

  const result: Record<string, string> = {};

  for (const [name, rawValue] of Object.entries(value)) {
    if (
      !name.trim() ||
      typeof rawValue !== 'string' ||
      !rawValue.trim()
    ) {
      throw new ApiError(
        400,
        'Every selected attribute must have a non-empty string value.',
        'INVALID_ATTRIBUTES',
      );
    }

    result[name] = rawValue.trim();
  }

  return result;
}

async function validateSelectedAttributes(
  client: PoolClient,
  productId: number,
  selected: Record<string, string>,
): Promise<Record<string, string>> {
  const attributeResult = await client.query<ProductAttributeRow>(
    `SELECT
       id,
       name,
       input_type,
       is_required,
       sort_order
     FROM product_attributes
     WHERE product_id = $1
       AND affects_stock = false
     ORDER BY sort_order, id`,
    [productId],
  );

  const attributes = attributeResult.rows;
  const allowedNames = new Set(attributes.map((attribute) => attribute.name));

  // Reject unknown attributes and stock-related attributes.
  for (const name of Object.keys(selected)) {
    if (!allowedNames.has(name)) {
      throw new ApiError(
        400,
        `Attribute "${name}" is not a selectable non-stock attribute for this product.`,
        'INVALID_ATTRIBUTE',
      );
    }
  }

  const attributeIds = attributes.map((attribute) => attribute.id);

  let options: AttributeOptionRow[] = [];

  if (attributeIds.length > 0) {
    const optionResult = await client.query<AttributeOptionRow>(
      `SELECT attribute_id, value
       FROM attribute_options
       WHERE attribute_id = ANY($1::bigint[])`,
      [attributeIds],
    );

    options = optionResult.rows;
  }

  const optionsByAttribute = new Map<number, Set<string>>();

  for (const option of options) {
    if (!optionsByAttribute.has(option.attribute_id)) {
      optionsByAttribute.set(option.attribute_id, new Set());
    }

    optionsByAttribute.get(option.attribute_id)!.add(option.value);
  }

  const validated: Record<string, string> = {};

  for (const attribute of attributes) {
    const value = selected[attribute.name];

    if (value === undefined) {
      if (attribute.is_required) {
        throw new ApiError(
          400,
          `Attribute "${attribute.name}" is required.`,
          'REQUIRED_ATTRIBUTE',
        );
      }

      continue;
    }

    if (attribute.input_type === 'select') {
      const allowedValues = optionsByAttribute.get(attribute.id);

      if (!allowedValues?.has(value)) {
        throw new ApiError(
          400,
          `Invalid option "${value}" for attribute "${attribute.name}".`,
          'INVALID_ATTRIBUTE_OPTION',
        );
      }
    }

    validated[attribute.name] = value;
  }

  return validated;
}

function sameAttributes(
  first: Record<string, string>,
  second: Record<string, string>,
): boolean {
  const normalize = (value: Record<string, string>) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );

  return normalize(first) === normalize(second);
}

async function changeQuantity(
  userId: number,
  selector: { productId?: number; variantId?: number },
  quantity: number,
  add: boolean,
  selectedAttributesInput?: unknown,
) {
  return withLockedCart(userId, async (client) => {
    const variant = await resolveVariant(client, selector);

    const { rows: [item] } = await client.query<ExistingCartItem>(
      `SELECT quantity, selected_attributes
       FROM cart_items
       WHERE user_id = $1
         AND variant_id = $2
       FOR UPDATE`,
      [userId, variant.id],
    );

    if (!add && !item) {
      throw new ApiError(
        404,
        'Cart item not found.',
        'CART_ITEM_NOT_FOUND',
      );
    }

    const newQuantity = add
      ? (item?.quantity ?? 0) + quantity
      : quantity;

    if (newQuantity > variant.stock) {
      throw outOfStock();
    }

    let selectedAttributes: Record<string, string>;

    if (selectedAttributesInput === undefined && item) {
      // Preserve the customer's previous selections.
      selectedAttributes = item.selected_attributes ?? {};
    } else {
      const parsed = parseSelectedAttributes(selectedAttributesInput);

      selectedAttributes = await validateSelectedAttributes(
        client,
        variant.product_id,
        parsed,
      );
    }

    if (
      add &&
      item &&
      !sameAttributes(
        item.selected_attributes ?? {},
        selectedAttributes,
      )
    ) {
      // One cart row exists per variant. Do not combine different
      // customer selections into the same quantity.
      if (
        Object.keys(item.selected_attributes ?? {}).length > 0 ||
        Object.keys(selectedAttributes).length === 0
      ) {
        throw new ApiError(
          409,
          'This variant is already in your cart with different attribute selections. Update or remove the existing item first.',
          'CART_ATTRIBUTE_CONFLICT',
        );
      }
    }

    await client.query(
      `INSERT INTO cart_items
         (user_id, product_id, variant_id, quantity, selected_attributes)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (user_id, variant_id)
       DO UPDATE SET
         quantity = EXCLUDED.quantity,
         selected_attributes = EXCLUDED.selected_attributes`,
      [
        userId,
        variant.product_id,
        variant.id,
        newQuantity,
        JSON.stringify(selectedAttributes),
      ],
    );

    return readCart(client, userId);
  });
}

// Get current customer's cart.
cartRoutes.get('/', async (_req, res) => {
  res.json(await readCart(database(), res.locals.session.user.id));
});

// Add item using the old productId API or the new variantId API.
cartRoutes.post('/items', async (req, res) => {
  const body = bodyObject(req.body);

  const hasProductId = body.productId !== undefined;
  const hasVariantId = body.variantId !== undefined;

  if (hasProductId === hasVariantId) {
    throw new ApiError(
      400,
      'Provide either productId or variantId.',
      'INVALID_CART_ITEM',
    );
  }

  const selector = hasVariantId
    ? { variantId: id(body.variantId) }
    : { productId: id(body.productId) };

  res.json(
    await changeQuantity(
      res.locals.session.user.id,
      selector,
      integer(body.quantity, 'quantity', 1),
      true,
      body.selectedAttributes,
    ),
  );
});

// Update the default variant using the old productId route.
cartRoutes.put('/items/:productId', async (req, res) => {
  const body = bodyObject(req.body);

  res.json(
    await changeQuantity(
      res.locals.session.user.id,
      { productId: id(req.params.productId) },
      integer(body.quantity, 'quantity', 1),
      false,
      body.selectedAttributes,
    ),
  );
});

// Update a specific variant.
cartRoutes.put('/items/variants/:variantId', async (req, res) => {
  const body = bodyObject(req.body);

  res.json(
    await changeQuantity(
      res.locals.session.user.id,
      { variantId: id(req.params.variantId) },
      integer(body.quantity, 'quantity', 1),
      false,
      body.selectedAttributes,
    ),
  );
});

// Remove all variants of a product using the old route.
cartRoutes.delete('/items/:productId', async (req, res) => {
  const userId = res.locals.session.user.id;
  const productId = id(req.params.productId);

  const cart = await withLockedCart(userId, async (client) => {
    const result = await client.query(
      `DELETE FROM cart_items
       WHERE user_id = $1 AND product_id = $2`,
      [userId, productId],
    );

    if (!result.rowCount) {
      throw new ApiError(
        404,
        'Cart item not found.',
        'CART_ITEM_NOT_FOUND',
      );
    }

    return readCart(client, userId);
  });

  res.json(cart);
});

// Remove one specific variant.
cartRoutes.delete('/items/variants/:variantId', async (req, res) => {
  const userId = res.locals.session.user.id;
  const variantId = id(req.params.variantId);

  const cart = await withLockedCart(userId, async (client) => {
    const result = await client.query(
      `DELETE FROM cart_items
       WHERE user_id = $1 AND variant_id = $2`,
      [userId, variantId],
    );

    if (!result.rowCount) {
      throw new ApiError(
        404,
        'Cart item not found.',
        'CART_ITEM_NOT_FOUND',
      );
    }

    return readCart(client, userId);
  });

  res.json(cart);
});

// Clear the cart.
cartRoutes.delete('/', async (_req, res) => {
  const userId = res.locals.session.user.id;

  const cart = await withLockedCart(userId, async (client) => {
    await client.query(
      'DELETE FROM cart_items WHERE user_id = $1',
      [userId],
    );

    return readCart(client, userId);
  });

  res.json(cart);
});
