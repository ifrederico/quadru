/**
 * The Square-item intents that more than one route posts to.
 *
 * The Catalog page, the Square Products page, and the single-item page all
 * render the same import and lifecycle controls (QuickImportAction,
 * SquareItemImport, the row overflow menu), and each used to carry its own
 * verbatim copy of the server half. The copies drifted: the 422 branch grew a
 * longer rationale on one page and a one-line version on the others, and the
 * cache-note comment went missing from a third. These helpers are that server
 * half, in one place, so the merchant strings and the error ladder can only
 * ever say one thing.
 *
 * The routes still own intent dispatch and how they obtain the Square item id
 * (a form field on the two list pages, the route param on the item page), and
 * they still own authentication: app.square.tsx authenticates per intent
 * branch while the other two authenticate once at the top of the action, so
 * these take an already-authenticated admin client and shop domain rather
 * than the request.
 */
import type { SquareItemImportActionData } from "../components/SquareItemImport";
import type { AdminGraphqlClient } from "./shopify-products";
import {
  SquareCatalogWritePermissionError,
  archiveSquareItem,
  deleteSquareItem,
  unarchiveSquareItem,
} from "./square/catalog-mutations";
import { clearComparisonContextCache } from "./catalog-compare";
import { ItemNotFoundError } from "./square/refresh";
import { refreshSidekickSquareIndexInBackground } from "./sidekick-read-model";
import {
  ShopifyWritePermissionError,
  buildImportPreview,
  importSquareItemToShopify,
} from "./shopify/import-from-square";

export type SquareImportIntent = "import-preview" | "import-item";

/**
 * Both import intents, returning the union SquareItemImport's hook already
 * reads. Callers decide which intents reach this (the item page never offers
 * a bulk import, for instance), so the intent is passed in rather than sniffed
 * out of the form.
 */
export async function handleSquareImportIntent(
  intent: SquareImportIntent,
  {
    admin,
    shop,
    squareItemId,
    uploadImage,
  }: {
    admin: AdminGraphqlClient;
    shop: string;
    squareItemId: string;
    uploadImage: boolean;
  },
): Promise<SquareItemImportActionData> {
  if (intent === "import-preview") {
    try {
      const importPreview = await buildImportPreview(admin, shop, squareItemId);
      return { importPreview };
    } catch (error) {
      if (error instanceof ItemNotFoundError) {
        return { importError: "This item no longer exists in the library." };
      }
      if (error instanceof Response) {
        return { importError: await error.text() };
      }
      console.error(
        `Failed to build import preview for Square item ${squareItemId}`,
        error,
      );
      return { importError: "Could not load the import preview. Try again." };
    }
  }

  try {
    const result = await importSquareItemToShopify(admin, shop, squareItemId, {
      uploadImage,
    });
    // No cache clear here: the importer grafts the new product into the
    // cached sweep itself, which a resweep could not see yet (Shopify's
    // product listing is search-indexed and lags fresh creates).

    return {
      imported: true as const,
      productTitle: result.title,
      imageWarning: result.imageWarning,
    };
  } catch (error) {
    if (error instanceof ShopifyWritePermissionError) {
      return { shopifyWritePermissionRequired: true as const };
    }
    if (error instanceof ItemNotFoundError) {
      return { importError: "This item no longer exists in the library." };
    }
    if (error instanceof Response) {
      // 422 carries blocker text: the item is not ready (missing SKU, already
      // imported), which is a different answer than a failed attempt. The
      // flag keeps the two distinguishable, and the bulk import summary
      // reports them separately so transient failures don't masquerade as
      // ineligible items.
      return error.status === 422
        ? { importBlocked: true as const, importError: await error.text() }
        : { importError: await error.text() };
    }
    console.error(
      `Failed to import Square item ${squareItemId} to Shopify`,
      error,
    );
    return { importError: "Could not import this item. Try again." };
  }
}

export type SquareItemLifecycleIntent =
  | "archive-item"
  | "unarchive-item"
  | "delete-item";

export type SquareItemLifecycleActionData =
  | { itemArchived: true }
  | { itemUnarchived: true }
  | { itemDeleted: true }
  | { itemNotFound: true }
  | { writePermissionRequired: true }
  | { actionError: string };

/**
 * Archive, unarchive, and delete, with the two follow-ups every one of them
 * owes the rest of the app.
 *
 * The comparison cache is cleared so the Catalog's comparisons pick the change
 * up right away instead of serving the cached sweep until it expires.
 *
 * The Sidekick restage is the durable half, and archiving is the same class of
 * problem as deleting, not a milder one: setSquareItemArchived writes
 * SquareItem.status locally and stageSquareVariations projects item.status
 * straight into SidekickSkuEntry.status, so without the restage Sidekick keeps
 * reporting the pre-archive status on every lookup that HITS, and a hit never
 * self-heals because sidekickResultNeedsRepair only fires on a miss. Delete is
 * worse still: the tombstone transaction inside deleteSquareItem cascades the
 * SquareItem cache row and its variations away, but the SQUARE rows built from
 * them survive until something rebuilds the index, so Sidekick would answer SKU
 * lookups with an item the merchant just deleted for as long as it takes the
 * next Square refresh to run. The restage is detached and per-process
 * deduplicated, the same way the Sidekick tool endpoint repairs a stale index:
 * the merchant's write must not wait on a whole-catalog restage, and the
 * rebuild is generation-fenced in PostgreSQL so a concurrent refresh cannot
 * lose to it. The coalescing latch makes the extra call sites free: back-to-back
 * archives collapse into one trailing restage.
 */
export async function handleSquareItemLifecycleIntent(
  intent: SquareItemLifecycleIntent,
  { shop, squareItemId }: { shop: string; squareItemId: string },
): Promise<SquareItemLifecycleActionData> {
  const verb =
    intent === "archive-item"
      ? "archive"
      : intent === "unarchive-item"
        ? "unarchive"
        : "delete";

  try {
    if (intent === "archive-item") {
      await archiveSquareItem(shop, squareItemId);
      clearComparisonContextCache(shop);
      refreshSidekickSquareIndexInBackground(shop);
      return { itemArchived: true as const };
    }
    if (intent === "unarchive-item") {
      await unarchiveSquareItem(shop, squareItemId);
      clearComparisonContextCache(shop);
      refreshSidekickSquareIndexInBackground(shop);
      return { itemUnarchived: true as const };
    }

    await deleteSquareItem(shop, squareItemId);
    clearComparisonContextCache(shop);
    refreshSidekickSquareIndexInBackground(shop);
    return { itemDeleted: true as const };
  } catch (error) {
    if (error instanceof ItemNotFoundError) {
      return { itemNotFound: true as const };
    }
    if (error instanceof SquareCatalogWritePermissionError) {
      return { writePermissionRequired: true as const };
    }
    console.error(`Failed to ${verb} Square item ${squareItemId}`, error);
    return { actionError: `Could not ${verb} this item. Try again.` };
  }
}
