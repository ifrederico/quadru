import crypto from "node:crypto";

import prisma from "../../db.server";
import { recordProductLink } from "../catalog-links";
import { normalizeSku } from "../catalog-compare";
import { runProviderCall } from "../provider-call-policy";
import type { ShopifyProductForSquare } from "../shopify/product-for-square";
import {
  INTERACTIVE_SQUARE_CALL,
  logProviderCallAttempt,
  SquareCallTimeoutError,
  type SquareCallOptions,
} from "./call";
import {
  listSquareCategories,
  listSquareTaxes,
  type CatalogObject,
  type SquareCategory,
  type SquareTax,
} from "./catalog";
import { SquareCatalogWritePermissionError } from "./catalog-mutations";
import {
  getSquareConnection,
  hasSquareScopes,
  squareFetch,
  squareFetchForm,
} from "./client";
import { SQUARE_CATALOG_WRITE_SCOPES } from "./oauth";

const SQUARE_STRING_LIMIT = 255;
const SQUARE_DESCRIPTION_LIMIT = 65_535;
const SQUARE_IMAGE_LIMIT_BYTES = 15 * 1024 * 1024;
const DEFAULT_SQUARE_PRODUCT_TYPE = "REGULAR";

const SQUARE_PRODUCT_TYPES = new Set([
  "FOOD_AND_BEV",
  "REGULAR",
  "EVENT",
  "DONATION",
  "DIGITAL",
  "LEGACY_SQUARE_ONLINE_SERVICE",
]);

type SkuCheckStatus =
  | "ready"
  | "missing"
  | "duplicate-product"
  | "exists-square"
  | "invalid-price";

export interface PublishSkuCheck {
  variantId: string;
  variantTitle: string;
  sku: string | null;
  normalizedSku: string | null;
  price: string;
  status: SkuCheckStatus;
  message: string;
}

export interface PublishPreview {
  product: {
    id: string;
    title: string;
    description: string | null;
    productType: string | null;
    status: string;
    imageUrl: string | null;
    currencyCode: string;
    variantCount: number;
  };
  categories: SquareCategory[];
  taxes: SquareTax[];
  suggestedCategoryIds: string[];
  suggestedCategoryName: string | null;
  suggestedTaxIds: string[];
  suggestedProductType: string;
  skuChecks: PublishSkuCheck[];
  notices: string[];
  blockers: string[];
}

interface BatchUpsertCatalogObjectsResponse {
  objects?: CatalogObject[];
  id_mappings?: Array<{
    client_object_id?: string;
    object_id?: string;
  }>;
  errors?: unknown[];
}

interface CreateCatalogImageResponse {
  image?: CatalogObject;
  errors?: unknown[];
}

interface CategoryResolution {
  categories: Array<{ id: string; name: string }>;
}

interface PublishInput {
  categoryIds?: string[];
  taxIds?: string[];
  productType?: string | null;
  uploadImage?: boolean;
}

export interface PublishResult {
  itemId: string;
  itemName: string;
  categoryName: string | null;
  categoryNames: string[];
  taxNames: string[];
  productType: string;
  variationCount: number;
  image: {
    uploaded: boolean;
    imageId: string | null;
    warning: string | null;
  };
}

// One row per cached Square item variation for this shop, the local
// stand-in for a live "does this SKU already exist in Square" call.
export interface ExistingSquareSku {
  sku: string | null;
  itemName: string;
  variationName: string | null;
}

async function loadExistingSquareSkus(
  shop: string,
): Promise<ExistingSquareSku[]> {
  const variations = await prisma.squareVariation.findMany({
    where: { shop },
    select: {
      sku: true,
      name: true,
      item: { select: { name: true } },
    },
  });

  return variations.map((variation) => ({
    sku: variation.sku,
    itemName: variation.item.name,
    variationName: variation.name,
  }));
}

function hasSku(raw: string | null | undefined): raw is string {
  return typeof raw === "string" && raw.trim().length > 0;
}

function sameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function suggestedCategory(
  categories: SquareCategory[],
  productType: string,
): { id: string | null; name: string | null } {
  const name = productType.trim();
  if (!name) return { id: null, name: null };
  const match = categories.find((category) => sameName(category.name, name));
  return { id: match?.id ?? null, name };
}

export function suggestedTaxes(taxes: SquareTax[]): string[] {
  const enabledTaxes = taxes.filter((tax) => tax.enabled);
  return enabledTaxes.length === 1 ? [enabledTaxes[0].id] : [];
}

export function parsePriceCents(price: string): number | null {
  const match = price.trim().match(/^(\d+)(?:\.(\d{1,}))?$/);
  if (!match) return null;

  const dollars = Number(match[1]);
  if (!Number.isSafeInteger(dollars)) return null;
  const decimals = (match[2] ?? "").padEnd(3, "0");
  const cents = Number(decimals.slice(0, 2));
  const roundUp = Number(decimals[2]) >= 5 ? 1 : 0;
  const amount = dollars * 100 + cents + roundUp;
  return Number.isSafeInteger(amount) ? amount : null;
}

function squareVariationName(variantTitle: string): string {
  const title = variantTitle.trim();
  return !title || title === "Default Title" ? "Regular" : title;
}

export function squareString(value: string): string {
  const trimmed = value.trim();
  const chars = [...trimmed];
  if (chars.length <= SQUARE_STRING_LIMIT) return trimmed;
  return `${chars.slice(0, SQUARE_STRING_LIMIT - 3).join("")}...`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function squareDescriptionHtml(value: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed
    .split(/\n{2,}/)
    .map((paragraph) => {
      const body = escapeHtml(paragraph.trim()).replace(/\n/g, "<br />");
      return body ? `<p>${body}</p>` : "";
    })
    .filter((paragraph) => paragraph)
    .join("");
}

function descriptionLength(value: string | null): number {
  return squareDescriptionHtml(value)?.length ?? 0;
}

function existingSkuByNormalized(
  existingSkus: ExistingSquareSku[],
): Map<string, ExistingSquareSku> {
  const existing = new Map<string, ExistingSquareSku>();
  for (const row of existingSkus) {
    if (!hasSku(row.sku)) continue;
    const key = normalizeSku(row.sku);
    if (!key || existing.has(key)) continue;
    existing.set(key, row);
  }
  return existing;
}

export function buildSkuChecks(
  product: ShopifyProductForSquare,
  existingSkus: ExistingSquareSku[],
): PublishSkuCheck[] {
  const existing = existingSkuByNormalized(existingSkus);
  const counts = new Map<string, number>();

  for (const variant of product.variants) {
    if (!hasSku(variant.sku)) continue;
    const key = normalizeSku(variant.sku);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return product.variants.map((variant) => {
    const normalizedSku = hasSku(variant.sku) ? normalizeSku(variant.sku) : null;
    const priceCents = parsePriceCents(variant.price);

    if (!normalizedSku) {
      return {
        variantId: variant.id,
        variantTitle: variant.title,
        sku: variant.sku,
        normalizedSku,
        price: variant.price,
        status: "missing",
        message: "Missing SKU",
      };
    }

    if ((counts.get(normalizedSku) ?? 0) > 1) {
      return {
        variantId: variant.id,
        variantTitle: variant.title,
        sku: variant.sku,
        normalizedSku,
        price: variant.price,
        status: "duplicate-product",
        message: "SKU is reused on this Shopify product",
      };
    }

    const squareRow = existing.get(normalizedSku);
    if (squareRow) {
      const variation =
        squareRow.variationName && squareRow.variationName !== "Regular"
          ? ` / ${squareRow.variationName}`
          : "";
      return {
        variantId: variant.id,
        variantTitle: variant.title,
        sku: variant.sku,
        normalizedSku,
        price: variant.price,
        status: "exists-square",
        message: `Already in Square: ${squareRow.itemName}${variation}`,
      };
    }

    if (priceCents === null) {
      return {
        variantId: variant.id,
        variantTitle: variant.title,
        sku: variant.sku,
        normalizedSku,
        price: variant.price,
        status: "invalid-price",
        message: "Price could not be converted to Square money",
      };
    }

    return {
      variantId: variant.id,
      variantTitle: variant.title,
      sku: variant.sku,
      normalizedSku,
      price: variant.price,
      status: "ready",
      message: "Ready",
    };
  });
}

function buildNotices(taxes: SquareTax[], taxIds: string[]): string[] {
  // Inventory is covered by the modal's own summary sentence; notices carry
  // only the account-specific tax situations.
  const notices: string[] = [];

  if (taxes.length === 0) {
    notices.push("No Square taxes were found for this account.");
  } else if (taxIds.length === 0) {
    notices.push("No Square tax is selected for this item.");
  }

  return notices;
}

export function blockersFor(
  skuChecks: PublishSkuCheck[],
  product: ShopifyProductForSquare,
): string[] {
  const blockers = skuChecks
    .filter((check) => check.status !== "ready")
    .map((check) => check.message);
  if (!product.title.trim()) blockers.push("Square item name is required");
  if (descriptionLength(product.description) > SQUARE_DESCRIPTION_LIMIT) {
    blockers.push("Customer-facing description is too long for Square");
  }
  return Array.from(new Set(blockers));
}

export async function buildPublishPreview(
  shop: string,
  product: ShopifyProductForSquare,
): Promise<PublishPreview> {
  const [categories, taxes, existingSkus] = await Promise.all([
    listSquareCategories(shop),
    listSquareTaxes(shop),
    loadExistingSquareSkus(shop),
  ]);
  const category = suggestedCategory(categories, product.productType);
  const categoryIds = category.id ? [category.id] : [];
  const taxIds = suggestedTaxes(taxes);
  const skuChecks = buildSkuChecks(product, existingSkus);

  return {
    product: {
      id: product.id,
      title: product.title,
      description: product.description,
      productType: product.productType.trim() || null,
      status: product.status,
      imageUrl: product.featuredImageUrl,
      currencyCode: product.currencyCode,
      variantCount: product.variants.length,
    },
    categories,
    taxes,
    suggestedCategoryIds: categoryIds,
    suggestedCategoryName: category.name,
    suggestedTaxIds: taxIds,
    suggestedProductType: DEFAULT_SQUARE_PRODUCT_TYPE,
    skuChecks,
    notices: buildNotices(taxes, taxIds),
    blockers: blockersFor(skuChecks, product),
  };
}

function uniqueStrings(values: string[] | undefined): string[] {
  return Array.from(
    new Set(
      (values ?? [])
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  );
}

// Categories are optional in v1: an empty request resolves to an empty
// selection rather than an error. Only a requested id that doesn't match a
// real Square category is rejected.
async function resolveCategories(
  shop: string,
  input: PublishInput,
): Promise<CategoryResolution> {
  const requestedCategoryIds = uniqueStrings(input.categoryIds);
  if (requestedCategoryIds.length === 0) return { categories: [] };

  const categories = await listSquareCategories(shop);
  const resolvedCategories: Array<{ id: string; name: string }> = [];
  for (const id of requestedCategoryIds) {
    const category = categories.find((item) => item.id === id);
    if (!category) {
      throw new Response("Choose valid Square categories", { status: 422 });
    }
    resolvedCategories.push({ id: category.id, name: category.name });
  }

  return { categories: resolvedCategories };
}

async function resolveTaxes(
  shop: string,
  input: PublishInput,
): Promise<{ taxIds: string[]; taxNames: string[] }> {
  const requestedTaxIds = uniqueStrings(input.taxIds);
  if (requestedTaxIds.length === 0) return { taxIds: [], taxNames: [] };

  const taxes = await listSquareTaxes(shop);
  const taxNames: string[] = [];
  for (const id of requestedTaxIds) {
    const tax = taxes.find((item) => item.id === id);
    if (!tax) {
      throw new Response("Choose valid Square taxes", { status: 422 });
    }
    taxNames.push(
      tax.percentage ? `${tax.name} (${tax.percentage}%)` : tax.name,
    );
  }

  return { taxIds: requestedTaxIds, taxNames };
}

function publishProductType(input: PublishInput): string {
  const type = input.productType?.trim() || DEFAULT_SQUARE_PRODUCT_TYPE;
  if (!SQUARE_PRODUCT_TYPES.has(type)) {
    throw new Response("Choose a valid Square item type", { status: 422 });
  }
  return type;
}

function mapResponseId(
  response: BatchUpsertCatalogObjectsResponse,
  temporaryId: string,
): string | null {
  return (
    response.id_mappings?.find(
      (mapping) => mapping.client_object_id === temporaryId,
    )?.object_id ?? null
  );
}

// The featured image moves up to 15 MB in each direction, so both legs get a
// longer per-attempt deadline than an ordinary interactive call — but still
// one that FITS the interactive operation budget, because a merchant is
// waiting on the publish. The whole step is best-effort (the caller downgrades
// any throw to a warning on an item that already exists), so a deadline here
// costs a warning, never the export.
const IMAGE_TRANSFER_CALL: SquareCallOptions = {
  ...INTERACTIVE_SQUARE_CALL,
  budget: { attemptTimeoutMs: 15_000, maxAttempts: 2 },
};

async function downloadFeaturedImage(
  imageUrl: string,
): Promise<{ blob: Blob; contentType: string }> {
  // Shopify's CDN, not the Admin API — but the same policy applies: bounded
  // attempts under one deadline, and a read is always safe to repeat.
  const result = await runProviderCall({
    provider: "SHOPIFY",
    operation: "GET cdn image",
    surface: IMAGE_TRANSFER_CALL.surface ?? "INTERACTIVE",
    budget: IMAGE_TRANSFER_CALL.budget,
    idempotency: "READ",
    log: logProviderCallAttempt,
    attempt: async (ctx) => {
      const response = await fetch(imageUrl, { signal: ctx.signal });
      // Drain inside the attempt: a deadline that covers only the response
      // headers would still let a slow image body stream forever.
      const blob = response.ok ? await response.blob() : null;
      return {
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get("content-type") ?? "",
        blob,
      };
    },
    classifyResult: (value) =>
      value.ok ? null : { httpStatus: value.status },
  });

  if (!result.ok) {
    const status = result.signal.httpStatus;
    throw status != null
      ? new Error(`Shopify image download failed (${status})`)
      : new SquareCallTimeoutError("GET cdn image", result.elapsedMs);
  }

  const blob = result.value.blob!;
  return { blob, contentType: result.value.contentType || blob.type };
}

async function uploadFeaturedImage(
  shop: string,
  itemId: string,
  product: ShopifyProductForSquare,
): Promise<PublishResult["image"]> {
  if (!product.featuredImageUrl) {
    return { uploaded: false, imageId: null, warning: null };
  }

  const { blob, contentType } = await downloadFeaturedImage(
    product.featuredImageUrl,
  );
  if (blob.size > SQUARE_IMAGE_LIMIT_BYTES) {
    return {
      uploaded: false,
      imageId: null,
      warning: "Featured image was larger than Square's 15 MB upload limit.",
    };
  }

  const extension = contentType.includes("png")
    ? "png"
    : contentType.includes("gif")
      ? "gif"
      : "jpg";
  const form = new FormData();
  form.append(
    "request",
    new Blob(
      [
        JSON.stringify({
          idempotency_key: crypto.randomUUID(),
          object_id: itemId,
          is_primary: true,
          image: {
            type: "IMAGE",
            id: `#quadru-image-${crypto.randomUUID()}`,
            image_data: { name: squareString(product.title) },
          },
        }),
      ],
      { type: "application/json" },
    ),
  );
  form.append("image_file", blob, `shopify-product.${extension}`);

  const data = await squareFetchForm<CreateCatalogImageResponse>(
    shop,
    "/v2/catalog/images",
    form,
    {
      ...IMAGE_TRANSFER_CALL,
      // The request part carries its own idempotency_key, and it is minted
      // once per upload above — so a resend after an ambiguous failure
      // attaches the same image rather than a second copy.
      idempotency: "IDEMPOTENT",
    },
  );
  if (data.errors?.length) {
    throw new Error(`Square image upload failed: ${JSON.stringify(data.errors)}`);
  }

  return {
    uploaded: true,
    imageId: data.image?.id ?? null,
    warning: null,
  };
}

export async function publishProductToSquare(
  shop: string,
  product: ShopifyProductForSquare,
  input: PublishInput,
): Promise<PublishResult> {
  const connection = await getSquareConnection(shop);
  if (
    !connection ||
    !hasSquareScopes(connection.scopes, SQUARE_CATALOG_WRITE_SCOPES)
  ) {
    throw new SquareCatalogWritePermissionError();
  }

  const [categoryResolution, taxResolution, existingSkus] = await Promise.all([
    resolveCategories(shop, input),
    resolveTaxes(shop, input),
    loadExistingSquareSkus(shop),
  ]);
  const productType = publishProductType(input);
  const categoryIds = categoryResolution.categories.map(
    (category) => category.id,
  );
  const skuChecks = buildSkuChecks(product, existingSkus);
  const blockers = blockersFor(skuChecks, product);
  if (blockers.length > 0) {
    throw new Response(blockers.join("\n"), { status: 422 });
  }

  // The Square write and the local ProductLink can't be one transaction, so
  // the exact request is persisted first. If a previous attempt died between
  // the two, this replays that request verbatim — same idempotency key,
  // byte-identical body (stored pre-serialized; a jsonb round trip would
  // reorder keys) — and Square answers with the objects created back then,
  // so the link attaches to them instead of a duplicate. A replay after
  // Square's idempotency window simply creates the item fresh; an orphan
  // from the first attempt stays visible as a Square-only row. Edits made
  // between the attempts surface as drift on the Catalog.
  const pendingWhere = { shop, shopifyProductId: product.id };
  const pending = await prisma.pendingSquareExport.findUnique({
    where: { shop_shopifyProductId: pendingWhere },
  });

  let bodyJson: string;
  let shopifyVariantIds: string[];
  if (pending) {
    const payload = pending.payload as {
      bodyJson: string;
      variantIds: string[];
    };
    bodyJson = payload.bodyJson;
    shopifyVariantIds = payload.variantIds;
  } else {
    const itemId = `#quadru-item-${crypto.randomUUID()}`;
    const descriptionHtml = squareDescriptionHtml(product.description);
    const variationObjects: CatalogObject[] = product.variants.map(
      (variant, index) => ({
        type: "ITEM_VARIATION",
        id: `#quadru-variation-${index}-${crypto.randomUUID()}`,
        present_at_all_locations: true,
        item_variation_data: {
          item_id: itemId,
          name: squareVariationName(variant.title),
          sku: variant.sku?.trim(),
          pricing_type: "FIXED_PRICING",
          price_money: {
            amount: parsePriceCents(variant.price),
            currency: product.currencyCode,
          },
          track_inventory: false,
          sellable: true,
          stockable: true,
        },
      }),
    );
    const item: CatalogObject = {
      type: "ITEM",
      id: itemId,
      present_at_all_locations: true,
      item_data: {
        name: squareString(product.title),
        ...(descriptionHtml ? { description_html: descriptionHtml } : {}),
        product_type: productType,
        ...(categoryIds.length > 0
          ? {
              categories: categoryIds.map((id) => ({ id })),
              reporting_category: { id: categoryIds[0] },
            }
          : {}),
        is_taxable: taxResolution.taxIds.length > 0,
        ...(taxResolution.taxIds.length > 0
          ? { tax_ids: taxResolution.taxIds }
          : {}),
        variations: variationObjects,
      },
    };
    bodyJson = JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      batches: [{ objects: [item] }],
    });
    shopifyVariantIds = product.variants.map((variant) => variant.id);
    await prisma.pendingSquareExport.create({
      data: {
        ...pendingWhere,
        payload: { bodyJson, variantIds: shopifyVariantIds },
      },
    });
  }

  // Temp ids come from the body actually sent — on a replay the current
  // product may have drifted from the stored request.
  const sentItem = (
    JSON.parse(bodyJson) as { batches: Array<{ objects: CatalogObject[] }> }
  ).batches[0].objects[0];
  const sentVariationIds = (sentItem.item_data?.variations ?? []).map(
    (variation) => variation.id,
  );

  const data = await squareFetch<BatchUpsertCatalogObjectsResponse>(
    shop,
    "/v2/catalog/batch-upsert",
    { method: "POST", body: bodyJson },
    {
      ...INTERACTIVE_SQUARE_CALL,
      // `bodyJson` is the PERSISTED PendingSquareExport payload, idempotency
      // key and all, so a resend of this exact body is deduplicated by Square
      // rather than creating a second item — the same property the pending
      // row's replay already relies on.
      idempotency: "IDEMPOTENT",
    },
  );
  if (data.errors?.length) {
    // The pending row stays: if Square actually applied this write, the
    // next attempt replays it and recovers the created objects.
    throw new Error(`Square publish failed: ${JSON.stringify(data.errors)}`);
  }

  const createdItemId = mapResponseId(data, sentItem.id);
  if (!createdItemId) {
    throw new Error("Square did not return a catalog item ID");
  }

  // Same contract as the import direction: the link is recorded the moment
  // the counterpart exists, before the image step gets a chance to fail.
  // Square's id_mappings resolve each variation's temp id to its real id.
  const variantPairs = shopifyVariantIds.flatMap((shopifyVariantId, index) => {
    const squareVariationId = mapResponseId(data, sentVariationIds[index]);
    return squareVariationId ? [{ shopifyVariantId, squareVariationId }] : [];
  });
  await recordProductLink(shop, "EXPORT", product.id, createdItemId, variantPairs);
  await prisma.pendingSquareExport.deleteMany({ where: pendingWhere });

  const categoryName = categoryResolution.categories[0]?.name ?? null;
  const categoryNames = categoryResolution.categories.map(
    (category) => category.name,
  );

  let image: PublishResult["image"] = {
    uploaded: false,
    imageId: null,
    warning: null,
  };
  try {
    if (input.uploadImage === false) {
      return {
        itemId: createdItemId,
        itemName: product.title,
        categoryName,
        categoryNames,
        taxNames: taxResolution.taxNames,
        productType,
        variationCount: product.variants.length,
        image,
      };
    }
    image = await uploadFeaturedImage(shop, createdItemId, product);
  } catch (error) {
    image = {
      uploaded: false,
      imageId: null,
      warning:
        error instanceof Error
          ? `Square item was created, but the image was not uploaded: ${error.message}`
          : "Square item was created, but the image was not uploaded.",
    };
  }

  return {
    itemId: createdItemId,
    itemName: product.title,
    categoryName,
    categoryNames,
    taxNames: taxResolution.taxNames,
    productType,
    variationCount: product.variants.length,
    image,
  };
}
