// -----------------------------------------------------------------------
// Read-only adapters for the inventory exposure audit (to-do.md C0.2).
//
// This is the ONLY place the audit touches Prisma or a provider, and every
// call here is a read: Prisma find* queries, one Shopify Admin GraphQL QUERY,
// and Square's non-mutating BatchRetrieveInventoryCounts (via the read-only
// fetchInventoryByLocation). It deliberately does NOT import the sync engine
// (app/.server/shopify/inventory-sync.ts) or squareFetch directly — both can
// issue provider writes — so no write-capable client method is reachable from
// the audit through this module. The pure core (./inventory-audit.ts) only
// ever sees the AuditDataSource port, never a client.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import { chunk } from "../lib/chunk";
import { adminForShop, SHOPIFY_NODES_BATCH } from "./shopify/admin-session";
import {
  runShopifyGraphqlRead,
  type ShopifyCallThrottleOptions,
} from "./shopify/call";
import { fetchInventoryByLocation } from "./square/inventory";
import type {
  AuditLinkRow,
  AuditShopRow,
  AuditSyncEventRow,
  HistoricalAuditDataSource,
  ShopifyAvailableRead,
} from "./inventory-audit";

// Read-only Shopify Admin query (API 2026-07). Reads available quantity and
// the tracked flag for a batch of inventory items at ONE location. Authored
// against the shopify-admin skill's doc search and validated with its
// validator; mirrors the sync engine's own read query, but is defined here so
// this module never imports the write-bearing sync engine.
const AUDIT_INVENTORY_LEVELS_QUERY = `#graphql
  query QuadruAuditInventoryLevels($ids: [ID!]!, $locationId: ID!) {
    nodes(ids: $ids) {
      id
      ... on InventoryItem {
        tracked
        inventoryLevel(locationId: $locationId) {
          quantities(names: ["available"]) {
            name
            quantity
          }
        }
      }
    }
  }
`;

interface AuditInventoryLevelsResponse {
  data?: {
    nodes?: Array<{
      id?: string | null;
      tracked?: boolean | null;
      inventoryLevel?: {
        quantities?: Array<{
          name?: string | null;
          quantity?: number | null;
        }> | null;
      } | null;
    } | null> | null;
  };
  errors?: Array<{ message?: string }>;
}

export interface ReadOnlyAuditSourceOptions {
  /** Shared throttle-policy knobs for the Shopify levels read. Production
   *  leaves this empty and takes the WORKER budget (the audit is a script);
   *  tests inject `sleep`/`budget` to drive the retry loop without real waits. */
  throttle?: ShopifyCallThrottleOptions;
}

/**
 * Construct the concrete read-only data source. Nothing returned here can
 * write; a read that fails throws, and the orchestrator turns that into an
 * explicit incomplete result (fail closed).
 */
export function createReadOnlyAuditSource(
  options: ReadOnlyAuditSourceOptions = {},
): HistoricalAuditDataSource {
  const throttle = options.throttle ?? {};
  return {
    async listSyncEnabledShops(): Promise<AuditShopRow[]> {
      const rows = await prisma.shopSettings.findMany({
        where: { inventorySyncEnabled: true },
        select: {
          shop: true,
          inventorySyncEnabled: true,
          inventoryAuthority: true,
          shopifyLocationGid: true,
          squareSyncLocationId: true,
        },
        orderBy: { shop: "asc" },
      });
      return rows.map((row) => ({
        shop: row.shop,
        inventorySyncEnabled: row.inventorySyncEnabled,
        inventoryAuthority: row.inventoryAuthority,
        shopifyLocationGid: row.shopifyLocationGid,
        squareSyncLocationId: row.squareSyncLocationId,
      }));
    },

    async listShopsWithSyncHistory(): Promise<AuditShopRow[]> {
      // Enumerate from the history being repaired, not today's enable flag.
      // Otherwise a shop disabled after the suspect window disappears from the
      // report and a "complete, zero-window" result can be false. Start from
      // SyncEvent as well as ShopSettings so retained history remains visible
      // even after settings were removed.
      const history = await prisma.syncEvent.findMany({
        distinct: ["shop"],
        select: { shop: true },
        orderBy: { shop: "asc" },
      });
      if (history.length === 0) return [];

      const settings = await prisma.shopSettings.findMany({
        where: { shop: { in: history.map((row) => row.shop) } },
        select: {
          shop: true,
          inventorySyncEnabled: true,
          inventoryAuthority: true,
          shopifyLocationGid: true,
          squareSyncLocationId: true,
        },
      });
      const settingsByShop = new Map(
        settings.map((row) => [row.shop, row] as const),
      );
      return history.map(({ shop }) => {
        const row = settingsByShop.get(shop);
        return {
          shop,
          inventorySyncEnabled: row?.inventorySyncEnabled ?? false,
          inventoryAuthority: row?.inventoryAuthority ?? null,
          shopifyLocationGid: row?.shopifyLocationGid ?? null,
          squareSyncLocationId: row?.squareSyncLocationId ?? null,
        };
      });
    },

    async listSquareLocations(shop) {
      const rows = await prisma.squareLocation.findMany({
        where: { shop },
        select: { squareLocationId: true, name: true },
        orderBy: { squareLocationId: "asc" },
      });
      return rows.map((row) => ({
        squareLocationId: row.squareLocationId,
        name: row.name,
      }));
    },

    async listLinks(shop): Promise<AuditLinkRow[]> {
      // The audit/reconciliation view depends on identity, so it counts only
      // ACTIVE links — a tombstoned link (P1-4) is retained for history but is
      // not a live pair to audit or reconcile.
      const links = await prisma.variantLink.findMany({
        where: { shop, status: "ACTIVE" },
        select: {
          id: true,
          shopifyVariantId: true,
          squareVariationId: true,
          inventoryItemId: true,
          lastSyncedQty: true,
          lastSyncedAt: true,
        },
        orderBy: { id: "asc" },
      });
      if (links.length === 0) return [];

      // Join cached Square variation metadata (sku + measurement unit) for the
      // fractional-precision classification. Read only.
      const variations = await prisma.squareVariation.findMany({
        where: {
          shop,
          squareVariationId: { in: links.map((l) => l.squareVariationId) },
        },
        select: {
          squareVariationId: true,
          sku: true,
          measurementUnitId: true,
          unitName: true,
        },
      });
      const byVariation = new Map(
        variations.map((v) => [v.squareVariationId, v] as const),
      );

      return links.map((link) => {
        const variation = byVariation.get(link.squareVariationId);
        // A missing cached variation row is NOT proof of "no measurement
        // unit" — record that the metadata was absent so the core marks the
        // link's precision UNKNOWN and the link incomplete, instead of
        // collapsing measurementUnitId to null and mislabeling it integer-safe.
        return {
          variantLinkId: link.id,
          shopifyVariantId: link.shopifyVariantId,
          squareVariationId: link.squareVariationId,
          inventoryItemId: link.inventoryItemId,
          sku: variation?.sku ?? null,
          lastSyncedQty: link.lastSyncedQty,
          lastSyncedAt: link.lastSyncedAt,
          variationMetadataFound: variation !== undefined,
          measurementUnitId: variation?.measurementUnitId ?? null,
          unitName: variation?.unitName ?? null,
        };
      });
    },

    async listSyncEvents(shop): Promise<AuditSyncEventRow[]> {
      const events = await prisma.syncEvent.findMany({
        where: { shop },
        select: {
          id: true,
          direction: true,
          status: true,
          variantLinkId: true,
          error: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      });
      return events.map((event) => ({
        id: event.id,
        direction: event.direction,
        status: event.status,
        variantLinkId: event.variantLinkId,
        error: event.error,
        createdAt: event.createdAt,
      }));
    },

    async readShopifyAvailable(
      shop,
      inventoryItemIds,
      locationGid,
    ): Promise<Map<string, ShopifyAvailableRead>> {
      const result = new Map<string, ShopifyAvailableRead>();
      if (inventoryItemIds.length === 0) return result;

      const admin = await adminForShop(shop);
      for (const batch of chunk(inventoryItemIds, SHOPIFY_NODES_BATCH)) {
        // Fail closed: a non-200, a transport failure or a top-level GraphQL
        // error must surface as an incomplete read, never a silently empty one.
        // The shared throttle policy (to-do.md P2-9.3) reschedules a top-level
        // THROTTLED — which Shopify reports over an HTTP 200, and which an audit
        // walking every linked item 250 at a time will hit — from
        // extensions.cost.throttleStatus, and still throws on anything it cannot
        // resolve inside the budget.
        const json = await runShopifyGraphqlRead<AuditInventoryLevelsResponse>({
          ...throttle,
          admin,
          query: AUDIT_INVENTORY_LEVELS_QUERY,
          variables: { ids: batch, locationId: locationGid },
          operation: "auditInventoryLevels",
          shop,
          failureLabel: "Shopify inventory read",
        });
        if (json.errors?.length) {
          throw new Error(
            json.errors
              .map((error) => error.message)
              .filter(Boolean)
              .join("; ") || "Shopify inventory read failed",
          );
        }
        for (const node of json.data?.nodes ?? []) {
          if (!node?.id) continue;
          const available =
            node.inventoryLevel?.quantities?.find(
              (entry) => entry.name === "available",
            )?.quantity ?? null;
          result.set(node.id, {
            available,
            tracked: node.tracked ?? false,
          });
        }
      }
      return result;
    },

    async readSquareAvailable(
      shop,
      variationIds,
      squareLocationId,
    ): Promise<Map<string, number>> {
      const result = new Map<string, number>();
      if (variationIds.length === 0) return result;

      // BatchRetrieveInventoryCounts (non-mutating): variationId -> per-location
      // IN_STOCK quantity. We keep only the mapped location's value. Quantities
      // are parsed as numbers, preserving fractional values so non-integral
      // exposure stays visible.
      const byVariation = await fetchInventoryByLocation(shop, variationIds);
      for (const [variationId, byLocation] of byVariation) {
        const quantity = byLocation.get(squareLocationId);
        if (quantity != null) result.set(variationId, quantity);
      }
      return result;
    },
  };
}
