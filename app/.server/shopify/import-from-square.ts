import prisma from "../../db.server";
import { formatMoney } from "../../lib/format";
import {
  deleteProductLink,
  findProductLinkBySquareItem,
  recordProductLink,
} from "../catalog-links";
import {
  collectShopifySkus,
  getComparisonContext,
  graftProductIntoSweep,
  normalizeSku,
} from "../catalog-compare";
import { getShopSettings } from "../shop-settings";
import {
  classifyFractionalSupport,
  roundQty,
  UNSUPPORTED_FRACTIONAL_INVENTORY,
} from "./inventory-sync";
import { fetchInventoryByLocation } from "../square/inventory";
import {
  runShopifyGraphql,
  runShopifyGraphqlRead,
  shopifyCallFailureMessage,
} from "./call";
import type { SweepVariantRow, AdminGraphqlClient } from "../shopify-products";
import { squareDescriptionHtml } from "../square/publish";
import { ItemNotFoundError } from "../square/refresh";

// The import-direction sibling of app/.server/square/publish.ts: creates a
// Shopify product from a locally cached Square item. Square stays the source
// for the item's data; nothing here writes back to Square.

// productSet in synchronous mode caps variants at 100. Shopify's own
// per-product ceiling is 2,048 these days, so this is the import's limit,
// not the platform's — raising it means switching the import to
// asynchronous productSet plus productOperation polling.
const IMPORT_MAX_VARIANTS = 100;
const DEFAULT_VARIATION_NAME = "Regular";
const VARIATION_OPTION_NAME = "Variation";

export class ShopifyWritePermissionError extends Error {
  constructor() {
    super("Quadru needs permission to create Shopify products");
    this.name = "ShopifyWritePermissionError";
  }
}

type ImportSkuCheckStatus =
  | "ready"
  | "missing"
  | "duplicate-item"
  | "exists-shopify"
  | "variable-price"
  | "currency-mismatch"
  // Square holds (or its measurement unit permits) a fractional count that
  // Shopify's integer stock cannot represent. Only ever set when this import
  // would SEED inventory — see buildImportSkuChecks (to-do.md P1-5.1/P1-5.2).
  | "fractional-inventory";

export interface ImportSkuCheck {
  variationId: string;
  variationName: string;
  sku: string | null;
  price: string | null;
  status: ImportSkuCheckStatus;
  message: string;
}

export interface ImportPreview {
  item: {
    squareItemId: string;
    name: string;
    description: string | null;
    imageUrl: string | null;
    variationCount: number;
  };
  skuChecks: ImportSkuCheck[];
  blockers: string[];
  // Whether this import will seed inventory (mapping set, the master toggle
  // on, and no operator suspension: see resolveSeed). Drives the import
  // modal's copy between "won't be set" and "arrives tracked with stock from
  // Square".
  seedingActive: boolean;
  // The resolved mapping behind seedingActive; the import consumes THIS so
  // preview copy and import behavior can never come from different settings
  // reads.
  seed: ImportInventorySeed | null;
}

export interface SquareVariationForImport {
  squareVariationId: string;
  name: string | null;
  sku: string | null;
  priceCents: number | null;
  currency: string | null;
  // { [squareLocationId]: quantity }, IN_STOCK only. See SquareVariation.
  // inventory in prisma/schema.prisma. Null when Square reported none.
  inventory: Record<string, number> | null;
  // Cached Square measurement-unit precision (SquareVariation
  // .measurementPrecision). > 0 means the unit permits fractional counts, so
  // seeding this variation into Shopify's integer stock would corrupt it.
  measurementPrecision: number | null;
}

interface SquareItemForImport {
  squareItemId: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  variations: SquareVariationForImport[];
}

export interface ImportInput {
  uploadImage?: boolean;
}

export interface ImportResult {
  productId: string;
  legacyResourceId: string;
  title: string;
  variantCount: number;
  imageWarning: string | null;
}

function hasSku(raw: string | null | undefined): raw is string {
  return typeof raw === "string" && raw.trim().length > 0;
}

// Square variations can come back with a blank name (or no name at all);
// Shopify option values can't be blank, so fall back the same way the export
// direction falls back a blank/default Shopify variant title.
export function importVariationName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  return trimmed || DEFAULT_VARIATION_NAME;
}

/** The merchant-facing reason a variation can't be imported while inventory
 *  seeding is on. Shared by the preview check and the import's live re-check so
 *  the modal and the 422 say the same thing. */
const FRACTIONAL_IMPORT_MESSAGE =
  "Square tracks this variation in fractional units, which Shopify inventory can't hold";

/** @param seed the resolved inventory-seeding mapping, or null when this import
 *  won't write any inventory. Only a SEEDING import can corrupt a fractional
 *  variation (it's the thing that writes a count and baselines the link), so
 *  the fractional check is scoped to that case — importing a weighted item with
 *  seeding off stays allowed and simply arrives untracked. */
export function buildImportSkuChecks(
  variations: SquareVariationForImport[],
  shopifySkus: Set<string>,
  shopCurrency: string | null,
  seed: ImportInventorySeed | null,
): ImportSkuCheck[] {
  const counts = new Map<string, number>();
  for (const variation of variations) {
    if (!hasSku(variation.sku)) continue;
    const key = normalizeSku(variation.sku);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return variations.map((variation) => {
    const variationName = importVariationName(variation.name);
    const normalizedSku = hasSku(variation.sku)
      ? normalizeSku(variation.sku)
      : null;
    const price = formatMoney(
      variation.priceCents,
      variation.currency ?? shopCurrency,
    );
    const base = {
      variationId: variation.squareVariationId,
      variationName,
      sku: variation.sku,
      price,
    };

    if (!normalizedSku) {
      return { ...base, status: "missing" as const, message: "Missing SKU" };
    }

    if ((counts.get(normalizedSku) ?? 0) > 1) {
      return {
        ...base,
        status: "duplicate-item" as const,
        message: "SKU is reused on this item",
      };
    }

    if (shopifySkus.has(normalizedSku)) {
      return {
        ...base,
        status: "exists-shopify" as const,
        message: `Already in Shopify: ${variation.sku?.trim()}`,
      };
    }

    if (variation.priceCents === null) {
      return {
        ...base,
        status: "variable-price" as const,
        message: "Variation has no fixed price",
      };
    }

    if (
      variation.currency &&
      shopCurrency &&
      variation.currency !== shopCurrency
    ) {
      return {
        ...base,
        status: "currency-mismatch" as const,
        message: `Priced in ${variation.currency}, not the store's ${shopCurrency}`,
      };
    }

    // Seeding import only: the same classification the sync engine's preview
    // and reconcile apply. Without this the import would round the count into
    // Shopify (roundQty) and baseline the link at the rounded value, so the
    // fractional guards elsewhere would never get to prevent the FIRST
    // corrupting write.
    if (
      seed &&
      classifyFractionalSupport({
        squareQty: variation.inventory?.[seed.squareLocationId],
        measurementPrecision: variation.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      return {
        ...base,
        status: "fractional-inventory" as const,
        message: FRACTIONAL_IMPORT_MESSAGE,
      };
    }

    return { ...base, status: "ready" as const, message: "Ready" };
  });
}

export function blockersForImport(
  skuChecks: ImportSkuCheck[],
  item: { name: string; variationCount: number },
): string[] {
  const blockers = skuChecks
    .filter((check) => check.status !== "ready")
    .map((check) => check.message);

  if (!item.name.trim()) blockers.push("Shopify product title is required");
  if (item.variationCount > IMPORT_MAX_VARIANTS) {
    blockers.push("Import supports up to 100 variations per item");
  }

  // Shopify rejects duplicate option values outright, so a name collision
  // (after the blank/default fallback above) has to block rather than import
  // two variants a merchant can no longer tell apart.
  const names = skuChecks.map((check) => check.variationName.toLowerCase());
  if (new Set(names).size !== names.length) {
    blockers.push("Variation names must be unique to import");
  }

  return Array.from(new Set(blockers));
}

async function loadCachedSquareItem(
  shop: string,
  squareItemId: string,
): Promise<SquareItemForImport> {
  const item = await prisma.squareItem.findUnique({
    where: { shop_squareItemId: { shop, squareItemId } },
    include: { variations: { orderBy: { ordinal: "asc" } } },
  });
  if (!item) throw new ItemNotFoundError(squareItemId);

  return {
    squareItemId: item.squareItemId,
    name: item.name,
    description: item.description,
    imageUrl: item.imageUrl,
    variations: item.variations.map((variation) => ({
      squareVariationId: variation.squareVariationId,
      name: variation.name,
      sku: variation.sku,
      priceCents: variation.priceCents,
      currency: variation.currency,
      inventory: variation.inventory as unknown as Record<
        string,
        number
      > | null,
      measurementPrecision: variation.measurementPrecision,
    })),
  };
}

const IMPORTED_PRODUCT_QUERY = `#graphql
  query QuadruImportedProduct($id: ID!) {
    product(id: $id) {
      id
      title
    }
  }
`;

/** "Already imported" cannot rely on the SKU sweep: Shopify's product
 *  listing is search-index backed, and a just-created draft is invisible
 *  there for a while. The local mapping row plus a direct product lookup
 *  (which has no index lag) closes that window; a mapping whose product the
 *  merchant deleted is dropped so the item can be imported again. */
async function alreadyImportedBlocker(
  admin: AdminGraphqlClient,
  shop: string,
  squareItemId: string,
): Promise<string | null> {
  const link = await findProductLinkBySquareItem(shop, squareItemId);
  if (!link) return null;

  // Fail closed on a read that never answered. "No product in the body" is what
  // makes this function DELETE the merchant's link, so it must mean "Shopify
  // said the product is gone", never "Shopify throttled us" or "the socket
  // died". Routing through the shared policy (to-do.md P2-9.3) both reschedules
  // a top-level THROTTLED (which arrives over an HTTP 200) and turns every
  // no-body outcome into a throw, so the import preview surfaces an error
  // instead of quietly dropping a live link.
  const json = await runShopifyGraphqlRead<{
    data?: { product?: { id: string; title: string } | null };
    errors?: Array<{ message?: string }>;
  }>({
    admin,
    query: IMPORTED_PRODUCT_QUERY,
    variables: { id: link.shopifyProductId },
    operation: "importedProduct",
    shop,
    surface: "INTERACTIVE",
    failureLabel: "Shopify product lookup",
  });
  // The other half of failing closed, and the half a body-shaped response can
  // still slip through. runShopifyGraphqlRead deliberately does NOT interpret
  // top-level GraphQL errors (see the contract on it in call.ts): it leaves
  // them in the body so each caller classifies them itself. An ACCESS_DENIED
  // (scopes revoked mid-session) or INTERNAL_SERVER_ERROR arrives as an HTTP
  // 200 whose body carries `errors` and no `product`, which is bit-for-bit
  // indistinguishable from "Shopify says this product is gone" once you only
  // look at `data.product`. Throwing here is what keeps the delete below
  // reachable ONLY by an affirmative answer, the same guard the sibling reads
  // in locations.ts and product-for-square.ts already apply.
  if (json.errors?.length) {
    throw new Error(
      `Shopify product lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  const product = json.data?.product;
  if (!product) {
    await deleteProductLink(link.id);
    return null;
  }
  return `Already imported to Shopify as "${product.title}"`;
}

// Resolves the active seeding mapping, or null when the merchant hasn't
// mapped both sides and flipped the master toggle on. This is the ONLY place
// the eligibility rule lives: the preview carries the resolved seed, and the
// import consumes it from there, so the modal's copy and the import's actual
// behavior always come from the same settings read at the same moment.
//
// The OPERATOR suspension is a conjunct here for the same reason it is one in
// getSyncConfig().enabled (see ./inventory-sync.ts): import seeding is an
// inventory WRITE. It fetches live Square counts, sends them to Shopify as
// inventoryQuantities, and stamps VariantLink.lastSyncedQty watermarks off
// them. Worse, the productSet upsert is keyed on the Square item id, so
// re-importing an already-imported item lands on the EXISTING product and
// overwrites its current stock at the mapped location.
//
// It has to be checked HERE and not left to the merchant's toggle, because the
// runbook (docs/deployment.md) deliberately leaves that toggle exactly as the
// merchant set it: suspending a shop must not destroy the record of which shops
// chose to sync. Before this conjunct existed, an operator who had suspended
// every shop and believed stock writes had stopped could still have a merchant
// click Import and push a bad release's Square-derived quantities into Shopify.
//
// Returning null rather than throwing is deliberate: null is the ordinary
// "no mapping" shape the whole module already supports, so a suspended shop's
// import simply arrives untracked instead of failing. The merchant is not the
// one being contained.
function resolveSeed(settings: {
  inventorySyncEnabled: boolean;
  squareSyncLocationId: string | null;
  shopifyLocationGid: string | null;
  inventorySyncSuspendedAt: Date | null;
}): ImportInventorySeed | null {
  return settings.inventorySyncEnabled &&
    settings.squareSyncLocationId &&
    settings.shopifyLocationGid &&
    !settings.inventorySyncSuspendedAt
    ? {
        squareLocationId: settings.squareSyncLocationId,
        shopifyLocationGid: settings.shopifyLocationGid,
      }
    : null;
}

export async function buildImportPreview(
  admin: AdminGraphqlClient,
  shop: string,
  squareItemId: string,
): Promise<ImportPreview> {
  const [item, context, importedBlocker, settings] = await Promise.all([
    loadCachedSquareItem(shop, squareItemId),
    getComparisonContext(admin, shop),
    alreadyImportedBlocker(admin, shop, squareItemId),
    getShopSettings(shop),
  ]);
  const shopifySkus = collectShopifySkus(context.summaries);
  // Resolved before the checks: whether this import seeds inventory decides
  // whether a fractional variation is a blocker at all.
  const seed = resolveSeed(settings);
  const skuChecks = buildImportSkuChecks(
    item.variations,
    shopifySkus,
    context.shopCurrency,
    seed,
  );
  const variationCount = item.variations.length;

  const blockers = blockersForImport(skuChecks, {
    name: item.name,
    variationCount,
  });
  if (importedBlocker) blockers.unshift(importedBlocker);

  return {
    item: {
      squareItemId: item.squareItemId,
      name: item.name,
      description: item.description,
      imageUrl: item.imageUrl,
      variationCount,
    },
    skuChecks,
    blockers,
    seedingActive: seed !== null,
    seed,
  };
}

function centsToDecimalString(cents: number): string {
  return (cents / 100).toFixed(2);
}

// Every ready check has already confirmed a fixed price; this documents that
// invariant at the one place that turns cents into the mutation's Money
// string, instead of casting past `| null` at the call site.
function requireFixedPriceCents(cents: number | null): number {
  if (cents === null) {
    throw new Error("Variation is missing a fixed price");
  }
  return cents;
}

export interface ImportInventorySeed {
  squareLocationId: string;
  shopifyLocationGid: string;
}

// Resolves each variation's seed quantity, preferring counts fetched live
// from Square: the cached per-location map goes stale whenever catalog
// auto-refresh is off, and a stale seed means a tracked draft carrying stock
// Square no longer has. Falls back to the cache when Square can't answer;
// the sync watermark is initialized to whatever was actually written, so the
// first count event or reconciliation corrects any residual drift either
// way.
//
// REFUSES rather than rounds (to-do.md P1-5.2). The preview already blocks a
// fractional variation, but it judges the CACHED count; this sees the live one
// that is actually about to be written, so it is the last and authoritative
// gate. Seeding a weighted variation is uniquely damaging: it would round the
// count into Shopify AND baseline VariantLink.lastSyncedQty at that rounded
// value, which is the one corrupting write no later fractional guard can
// prevent — every other path refuses to touch a link that was never baselined.
// After this returns, roundQty only ever normalizes an already-integral float.
class FractionalSeedError extends Response {
  constructor(variationNames: string[]) {
    super(
      variationNames
        .map((name) => `${name}: ${FRACTIONAL_IMPORT_MESSAGE}`)
        .join("\n"),
      { status: 422 },
    );
  }
}

async function resolveSeedQuantities(
  shop: string,
  variations: SquareVariationForImport[],
  seed: ImportInventorySeed,
): Promise<Map<string, number>> {
  let fresh: Map<string, Map<string, number>> | null = null;
  try {
    fresh = await fetchInventoryByLocation(
      shop,
      variations.map((variation) => variation.squareVariationId),
    );
  } catch {
    fresh = null;
  }

  const quantities = new Map<string, number>();
  const rejected: string[] = [];
  for (const variation of variations) {
    const freshQty = fresh
      ?.get(variation.squareVariationId)
      ?.get(seed.squareLocationId);
    const cachedQty = variation.inventory?.[seed.squareLocationId];
    const resolved = freshQty ?? cachedQty ?? 0;
    if (
      classifyFractionalSupport({
        squareQty: resolved,
        measurementPrecision: variation.measurementPrecision,
      }) === UNSUPPORTED_FRACTIONAL_INVENTORY
    ) {
      rejected.push(importVariationName(variation.name));
      continue;
    }
    quantities.set(variation.squareVariationId, roundQty(resolved));
  }
  if (rejected.length > 0) throw new FractionalSeedError(rejected);
  return quantities;
}

// The per-variant slice of the seed: the mapped Shopify location plus the
// already-resolved quantity for this one variation.
export interface ImportVariantSeed {
  shopifyLocationGid: string;
  quantity: number;
}

// Pulled out of the productInput.variants map so tests can assert the exact
// shape with and without seeding, without going through HTTP. When seed is
// null the returned object must be byte-identical to the no-seeding shape
// import always had: no inventoryItem/inventoryQuantities keys at all.
export function buildImportVariantInput(
  variation: SquareVariationForImport,
  variationName: string,
  seed: ImportVariantSeed | null,
) {
  const base = {
    optionValues: [
      { optionName: VARIATION_OPTION_NAME, name: variationName },
    ],
    price: centsToDecimalString(requireFixedPriceCents(variation.priceCents)),
    sku: (variation.sku ?? "").trim(),
  };
  if (!seed) return base;

  return {
    ...base,
    inventoryItem: { tracked: true },
    inventoryQuantities: [
      {
        locationId: seed.shopifyLocationGid,
        name: "available",
        quantity: seed.quantity,
      },
    ],
  };
}

interface GraphqlErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

function isAccessDeniedError(errors: GraphqlErrorEntry[] | undefined): boolean {
  return (errors ?? []).some(
    (error) =>
      error.extensions?.code === "ACCESS_DENIED" ||
      /ACCESS_DENIED/i.test(error.message ?? ""),
  );
}

interface ProductSetUserError {
  field: string[] | null;
  message: string;
}

interface ProductSetResult {
  product: {
    id: string;
    legacyResourceId: string;
    title: string;
    variants?: {
      nodes?: Array<{
        id?: string | null;
        selectedOptions?: Array<{ value?: string | null }> | null;
        inventoryItem?: { id?: string | null } | null;
      }>;
    } | null;
  } | null;
  userErrors: ProductSetUserError[];
}

interface ProductSetResponseBody {
  data?: { productSet?: ProductSetResult | null };
  errors?: GraphqlErrorEntry[];
}

// The custom-ID metafield productSet upserts by. The create and the local
// ProductLink can't be one transaction, so a crash can leave a product with
// no link; the next attempt matches this metafield and updates that product
// instead of creating a duplicate.
const IMPORT_CUSTOM_ID = { namespace: "quadru", key: "square_item_id" };

// Custom-ID upserts refuse to run without a metafield definition of type
// "id" for that namespace/key, so each shop gets one created on its first
// import. "TAKEN" means it already exists — the normal case ever after.
const CUSTOM_ID_DEFINITION_MUTATION = `#graphql
  mutation QuadruEnsureCustomIdDefinition($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { code message }
    }
  }
`;

const customIdDefinitionReady = new Set<string>();

async function ensureCustomIdDefinition(
  admin: AdminGraphqlClient,
  shop: string,
): Promise<void> {
  if (customIdDefinitionReady.has(shop)) return;

  // A MUTATION, so the retry decision is stated here rather than inferred. A
  // resend is IDEMPOTENT: the definition is keyed by a FIXED namespace/key pair,
  // so Shopify answers a second create with userErrors code "TAKEN" — which the
  // handling below already treats as the normal case — and there is no way for a
  // repeat to mint a second definition. That makes even an AMBIGUOUS outcome
  // (5xx, timeout, socket error) safe to resend, on top of the THROTTLED
  // reschedule this call site had no handling for at all. The merchant is
  // waiting on the import modal, so it runs on the INTERACTIVE surface.
  const { result, last } = await runShopifyGraphql({
    admin,
    query: CUSTOM_ID_DEFINITION_MUTATION,
    variables: {
      definition: {
        name: "Square item id",
        namespace: IMPORT_CUSTOM_ID.namespace,
        key: IMPORT_CUSTOM_ID.key,
        type: "id",
        ownerType: "PRODUCT",
        description:
          "Quadru: the Square catalog item this product was imported from",
      },
    },
    operation: "metafieldDefinitionCreate",
    shop,
    idempotency: "IDEMPOTENT",
    surface: "INTERACTIVE",
  });
  if (!last) {
    throw new Error(
      `Shopify metafield definition request failed (${shopifyCallFailureMessage(result)})`,
    );
  }
  if (!last.ok) {
    throw new Error(
      `Shopify metafield definition request failed (${last.status})`,
    );
  }
  if (last.parseError) {
    throw new Error(
      `Shopify metafield definition request failed (${last.parseError})`,
    );
  }
  const json = (last.json ?? {}) as {
    data?: {
      metafieldDefinitionCreate?: {
        userErrors?: Array<{ code?: string | null; message?: string | null }>;
      } | null;
    };
    errors?: GraphqlErrorEntry[];
  };
  if (isAccessDeniedError(json.errors)) {
    throw new ShopifyWritePermissionError();
  }
  if (json.errors?.length) {
    throw new Response(
      `Shopify rejected the import setup: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
      { status: 502 },
    );
  }
  const blocking = (
    json.data?.metafieldDefinitionCreate?.userErrors ?? []
  ).filter((error) => error.code !== "TAKEN");
  if (blocking.length > 0) {
    throw new Response(
      `Shopify rejected the import setup: ${blocking
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
      { status: 502 },
    );
  }
  customIdDefinitionReady.add(shop);
}

const IMPORT_PRODUCT_SET_MUTATION = `#graphql
  mutation QuadruImportProductSet(
    $input: ProductSetInput!
    $identifier: ProductSetIdentifiers
  ) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product {
        id
        legacyResourceId
        title
        variants(first: ${IMPORT_MAX_VARIANTS}) {
          nodes {
            id
            selectedOptions {
              value
            }
            inventoryItem {
              id
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// A separate call, scoped to just the `files` field, run against the product
// just created. Bundling the image into the create call would make a bad
// image URL fail the whole product (productSet is all-or-nothing), which
// breaks the "image failure is a warning, not a blocker" contract the export
// direction already promises. productCreateMedia would do this in one
// mutation, but it's deprecated in favor of productSet and pulls in several
// scopes (read_files, read_themes, read_orders, ...) this app has no reason to
// request; a second productSet call needs nothing beyond write_products.
const IMPORT_PRODUCT_IMAGE_MUTATION = `#graphql
  mutation QuadruImportProductImage(
    $identifier: ProductSetIdentifiers!
    $input: ProductSetInput!
  ) {
    productSet(identifier: $identifier, input: $input, synchronous: true) {
      product {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

async function callProductSet(
  admin: AdminGraphqlClient,
  query: string,
  variables: Record<string, unknown>,
  shop?: string,
): Promise<ProductSetResult> {
  // Shopify throttles productSet under load. The shared throttle policy
  // (to-do.md P2-9.3) detects a top-level THROTTLED even over an HTTP 200 and
  // reschedules the resend from extensions.cost.throttleStatus. A resend is
  // safe because productSet upserts by the item's customId (create) or by the
  // product id (image) — a repeat lands on the SAME product, never a duplicate
  // — so this is an IDEMPOTENT operation. The merchant is waiting on the modal,
  // so it runs on the INTERACTIVE surface, which never sits through a long
  // provider backoff. Non-throttle bodies flow through to the existing
  // access-denied / userError / payload handling below unchanged.
  const { result, last } = await runShopifyGraphql({
    admin,
    query,
    variables,
    operation: "productSet",
    shop,
    idempotency: "IDEMPOTENT",
    surface: "INTERACTIVE",
  });

  if (!last || (!last.ok && last.parseError)) {
    // Never produced a parseable response (transport, timeout, or a non-2xx
    // with a non-JSON body): the same signal the old `!response.ok` path threw.
    const status = last?.status ?? (result.ok ? "unknown" : result.reason);
    throw new Error(`Shopify product creation failed (${status})`);
  }
  if (!last.ok) {
    throw new Error(`Shopify product creation failed (${last.status})`);
  }
  if (last.parseError) {
    throw new Error(`Shopify product creation failed (${last.parseError})`);
  }
  const json = (last.json ?? {}) as ProductSetResponseBody;

  if (isAccessDeniedError(json.errors)) {
    throw new ShopifyWritePermissionError();
  }
  if (json.errors?.length) {
    // A Response surfaces Shopify's actual reason in the import modal
    // instead of the generic "try again" line.
    throw new Response(
      `Shopify could not create the product: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
      { status: 502 },
    );
  }

  const payload = json.data?.productSet;
  if (!payload) {
    throw new Error("Shopify did not return product data");
  }
  return payload;
}

export async function importSquareItemToShopify(
  admin: AdminGraphqlClient,
  shop: string,
  squareItemId: string,
  input: ImportInput,
): Promise<ImportResult> {
  const preview = await buildImportPreview(admin, shop, squareItemId);
  if (preview.blockers.length > 0) {
    throw new Response(preview.blockers.join("\n"), { status: 422 });
  }

  const previewSeed = preview.seed;

  const item = await loadCachedSquareItem(shop, squareItemId);
  const previewSeedQuantities = previewSeed
    ? await resolveSeedQuantities(shop, item.variations, previewSeed)
    : null;

  // Second suspension read, immediately before the write. resolveSeed above
  // decided eligibility, but everything between that decision and this line is
  // network: the whole-store variant sweep behind the preview, then the live
  // Square count fetch in resolveSeedQuantities. An operator running the
  // containment runbook lands in that window often enough to matter, and the
  // point of the lever is that a hold thrown at time T stops the writes issued
  // after T, not only the ones that had not started resolving yet.
  //
  // Read straight from the settings row rather than through getSyncConfig,
  // which caches for 30s: a containment check must not answer from a snapshot
  // taken before the hold. Degrading to an untracked import (seed null) is the
  // same outcome as being suspended at eligibility time, so there is exactly
  // one behaviour to reason about.
  const suspendedBeforeWrite =
    previewSeed !== null &&
    (await getShopSettings(shop)).inventorySyncSuspendedAt !== null;
  const seed = suspendedBeforeWrite ? null : previewSeed;
  const seedQuantities = suspendedBeforeWrite ? null : previewSeedQuantities;

  const variantSeed = (variation: SquareVariationForImport) =>
    seed && seedQuantities
      ? {
          shopifyLocationGid: seed.shopifyLocationGid,
          quantity: seedQuantities.get(variation.squareVariationId) ?? 0,
        }
      : null;

  const title = item.name.trim();
  const descriptionHtml = squareDescriptionHtml(item.description);
  const variationNames = item.variations.map((variation) =>
    importVariationName(variation.name),
  );

  const productInput = {
    title,
    status: "DRAFT",
    ...(descriptionHtml ? { descriptionHtml } : {}),
    productOptions: [
      {
        name: VARIATION_OPTION_NAME,
        values: variationNames.map((name) => ({ name })),
      },
    ],
    variants: item.variations.map((variation, index) =>
      buildImportVariantInput(variation, variationNames[index], variantSeed(variation)),
    ),
  };

  await ensureCustomIdDefinition(admin, shop);

  const { product, userErrors } = await callProductSet(
    admin,
    IMPORT_PRODUCT_SET_MUTATION,
    {
      input: productInput,
      // Upsert by the Square item's id (see IMPORT_CUSTOM_ID): a retry after
      // a crash between create and link lands on the product created the
      // first time instead of a duplicate.
      identifier: {
        customId: { ...IMPORT_CUSTOM_ID, value: squareItemId },
      },
    },
    shop,
  );
  if (userErrors.length > 0) {
    throw new Response(userErrors.map((error) => error.message).join("\n"), {
      status: 422,
    });
  }
  if (!product) {
    throw new Error("Shopify did not return the created product");
  }

  // Recorded before the image step: the product exists from this point on,
  // and the link is what blocks a duplicate import while Shopify's search
  // index catches up. Variation names are blocker-enforced unique, so the
  // created variants' option values join deterministically back to the
  // Square variation at each index.
  const variantByName = new Map<
    string,
    { id: string; inventoryItemId: string | null }
  >();
  for (const node of product.variants?.nodes ?? []) {
    const value = node.selectedOptions?.[0]?.value;
    if (value && node.id) {
      variantByName.set(value, {
        id: node.id,
        inventoryItemId: node.inventoryItem?.id ?? null,
      });
    }
  }
  const variantPairs = item.variations.flatMap((variation, index) => {
    const matched = variantByName.get(variationNames[index]);
    return matched
      ? [
          {
            shopifyVariantId: matched.id,
            squareVariationId: variation.squareVariationId,
            inventoryItemId: matched.inventoryItemId,
            // The seeded quantity was just written to Shopify FROM Square's
            // count, so it's the first value both sides agree on: without
            // this initial watermark, the seed's own inventory_levels/update
            // webhook would read as unknown territory and could replay the
            // seed into Square as a phantom adjustment.
            lastSyncedQty: seedQuantities
              ? (seedQuantities.get(variation.squareVariationId) ?? 0)
              : null,
          },
        ]
      : [];
  });
  await recordProductLink(
    shop,
    "IMPORT",
    product.id,
    squareItemId,
    variantPairs,
  );

  // When seeding, every graft row for this product carries the same total
  // (Shopify's own product.totalInventory is a per-product sum, not
  // per-variant: see ShopifyProductSummary.totalInventory in
  // catalog-compare.ts, which reads only the first row's value).
  const graftQuantities = seedQuantities
    ? item.variations.map(
        (variation) => seedQuantities.get(variation.squareVariationId) ?? 0,
      )
    : null;
  const totalSeededQuantity = graftQuantities
    ? graftQuantities.reduce((sum, quantity) => sum + quantity, 0)
    : 0;

  // Graft the new product into the cached sweep so the Catalog shows it (and
  // its Square match) immediately instead of waiting out the index lag.
  const graftRows: SweepVariantRow[] = item.variations.map(
    (variation, index) => ({
      // Real variant ids (captured above for the link) keep the grafted rows
      // verifiable against the variant links; the synthetic id is only a
      // fallback for a variant productSet failed to echo back.
      variantId:
        variantByName.get(variationNames[index])?.id ??
        `${product.id}:imported:${index}`,
      variantTitle: variationNames[index],
      sku: (variation.sku ?? "").trim() || null,
      priceCents: variation.priceCents,
      inventoryQuantity: graftQuantities ? graftQuantities[index] : null,
      productId: product.id,
      productTitle: product.title,
      productStatus: "DRAFT",
      productType: null,
      productTotalInventory: graftQuantities ? totalSeededQuantity : 0,
      productCreatedAtMs: Date.now(),
      // A just-created product: stamp it as the newest revision so the graft
      // wins any event-time ordering against a stale cached row (P2-6.4).
      productUpdatedAtMs: Date.now(),
      variantImageUrl: null,
      // The import uploads the Square item's image, so it is also the best
      // guess for the new product's thumbnail until the next real sweep.
      productImageUrl: item.imageUrl,
    }),
  );
  graftProductIntoSweep(shop, graftRows);

  let imageWarning: string | null = null;
  if (input.uploadImage && item.imageUrl) {
    try {
      const imageResult = await callProductSet(
        admin,
        IMPORT_PRODUCT_IMAGE_MUTATION,
        {
          identifier: { id: product.id },
          input: {
            files: [{ originalSource: item.imageUrl, contentType: "IMAGE" }],
          },
        },
        shop,
      );
      if (imageResult.userErrors.length > 0) {
        imageWarning = `Shopify product was created, but the image was not uploaded: ${imageResult.userErrors
          .map((error) => error.message)
          .join("; ")}`;
      }
    } catch (error) {
      const reason =
        error instanceof Response
          ? await error.text()
          : error instanceof Error
            ? error.message
            : null;
      imageWarning = reason
        ? `Shopify product was created, but the image was not uploaded: ${reason}`
        : "Shopify product was created, but the image was not uploaded.";
    }
  }

  return {
    productId: product.id,
    legacyResourceId: product.legacyResourceId,
    title: product.title,
    variantCount: item.variations.length,
    imageWarning,
  };
}
