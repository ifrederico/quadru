// -----------------------------------------------------------------------
// Adapters for the catalog-link verifier (to-do.md P1-4.4).
//
// The read-only source is the ONLY place the verifier touches Prisma or a
// provider for READS, and every read here is non-mutating: Prisma find*
// queries, one Shopify Admin GraphQL `nodes` existence QUERY, and Square's
// non-mutating BatchRetrieveCatalogObjects. It never imports the sync engine
// or a write-capable client method, so no provider write is reachable from a
// report-mode run.
//
// The repair applier is a SEPARATE port, constructed only when the operator
// asks for repair. It performs the sole write — transitioning still-ACTIVE
// links out of ACTIVE via app/.server/catalog-links.ts — and nothing else.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import { chunk } from "../lib/chunk";
import { applyLinkVerificationRepairs } from "./catalog-links";
import { adminForShop, SHOPIFY_NODES_BATCH } from "./shopify/admin-session";
import {
  runShopifyGraphqlRead,
  type ShopifyCallThrottleOptions,
} from "./shopify/call";
import { batchRetrieveCatalogObjects } from "./square/catalog";
import type {
  AppliedRepairOutcome,
  LinkRepairApplier,
  LinkVerificationSource,
  ShopVerificationPlan,
  VerificationProductLinkRow,
  VerificationVariantLinkRow,
} from "./link-verification";

// Read-only Shopify Admin existence query (API 2026-07). `nodes` returns each
// requested id that still resolves and a null entry for one that does not, so
// the set of returned ids IS the set of surviving objects — products, variants,
// and inventory items alike (all implement Node). Authored against the
// shopify-admin skill's doc search and validated with its validator. Defined
// here so this module never imports the write-bearing sync engine.
const VERIFY_LINK_NODES_QUERY = `#graphql
  query QuadruVerifyLinkNodes($ids: [ID!]!) {
    nodes(ids: $ids) {
      id
    }
  }
`;

interface VerifyLinkNodesResponse {
  data?: {
    nodes?: Array<{ id?: string | null } | null> | null;
  };
  errors?: Array<{ message?: string }>;
}

export interface ReadOnlyVerificationSourceOptions {
  /** Shared throttle-policy knobs for the Shopify existence read. Production
   *  leaves this empty and takes the WORKER budget (the verifier is a script);
   *  tests inject `sleep`/`budget` to drive the retry loop without real waits. */
  throttle?: ShopifyCallThrottleOptions;
}

/**
 * Construct the read-only verification source. Nothing here can write; a read
 * that fails throws, and the orchestrator turns that into a fail-closed
 * incomplete shop (no link transitioned).
 */
export function createReadOnlyVerificationSource(
  options: ReadOnlyVerificationSourceOptions = {},
): LinkVerificationSource {
  const throttle = options.throttle ?? {};
  return {
    async listShopsWithActiveLinks(): Promise<string[]> {
      const rows = await prisma.productLink.findMany({
        where: { status: "ACTIVE" },
        distinct: ["shop"],
        select: { shop: true },
        orderBy: { shop: "asc" },
      });
      return rows.map((row) => row.shop);
    },

    async listActiveProductLinks(
      shop,
    ): Promise<VerificationProductLinkRow[]> {
      const rows = await prisma.productLink.findMany({
        where: { shop, status: "ACTIVE" },
        select: {
          id: true,
          shopifyProductId: true,
          squareItemId: true,
          source: true,
        },
        orderBy: { id: "asc" },
      });
      return rows.map((row) => ({
        id: row.id,
        shopifyProductId: row.shopifyProductId,
        squareItemId: row.squareItemId,
        source: row.source,
      }));
    },

    async listActiveVariantLinks(
      shop,
    ): Promise<VerificationVariantLinkRow[]> {
      const rows = await prisma.variantLink.findMany({
        where: { shop, status: "ACTIVE" },
        select: {
          id: true,
          productLinkId: true,
          shopifyVariantId: true,
          squareVariationId: true,
          inventoryItemId: true,
        },
        orderBy: { id: "asc" },
      });
      return rows.map((row) => ({
        id: row.id,
        productLinkId: row.productLinkId,
        shopifyVariantId: row.shopifyVariantId,
        squareVariationId: row.squareVariationId,
        inventoryItemId: row.inventoryItemId,
      }));
    },

    async checkShopifyObjectsExist(shop, ids): Promise<Set<string>> {
      const existing = new Set<string>();
      if (ids.length === 0) return existing;

      const admin = await adminForShop(shop);
      for (const batch of chunk(ids, SHOPIFY_NODES_BATCH)) {
        // Fail closed: a non-200, a transport failure or a top-level GraphQL
        // error must surface as a failed read (→ incomplete shop), never a
        // silently empty existence set that would look like "every object is
        // gone" and tombstone every link in the shop. The shared throttle policy
        // (to-do.md P2-9.3) reschedules a top-level THROTTLED — which Shopify
        // reports over an HTTP 200 and which this read, batching 250 ids per
        // request across a whole shop, is a prime candidate for — and still
        // throws on everything it cannot resolve.
        const json = await runShopifyGraphqlRead<VerifyLinkNodesResponse>({
          ...throttle,
          admin,
          query: VERIFY_LINK_NODES_QUERY,
          variables: { ids: batch },
          operation: "verifyLinkNodes",
          shop,
          failureLabel: "Shopify existence read",
        });
        if (json.errors?.length) {
          throw new Error(
            json.errors
              .map((error) => error.message)
              .filter(Boolean)
              .join("; ") || "Shopify existence read failed",
          );
        }
        for (const node of json.data?.nodes ?? []) {
          if (node?.id) existing.add(node.id);
        }
      }
      return existing;
    },

    async checkSquareObjectsExist(shop, ids): Promise<Set<string>> {
      const existing = new Set<string>();
      if (ids.length === 0) return existing;

      // BatchRetrieveCatalogObjects returns only objects that still exist (a
      // deleted id is simply absent), so the returned ids are the survivors.
      const { objects } = await batchRetrieveCatalogObjects(shop, ids);
      for (const object of objects) {
        if (object.id) existing.add(object.id);
      }
      return existing;
    },
  };
}

/**
 * Construct the repair applier — the ONE write capability, wired in only for a
 * `--repair` run. Maps a shop's plan onto the durable transition writer in
 * catalog-links.ts, which only ever touches still-ACTIVE rows.
 */
export function createLinkRepairApplier(): LinkRepairApplier {
  return {
    async applyShopRepairs(
      shop: string,
      plan: ShopVerificationPlan,
      now: Date,
    ): Promise<AppliedRepairOutcome> {
      return applyLinkVerificationRepairs({
        shop,
        transitions: plan.transitions,
        verifiedProductLinkIds: plan.verifiedProductLinkIds,
        verifiedVariantLinkIds: plan.verifiedVariantLinkIds,
        now,
      });
    },
  };
}
