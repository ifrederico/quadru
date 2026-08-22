// -----------------------------------------------------------------------
// The Shopify protected-customer-data (PCD) pending marker, and the one way
// to clear it.
//
// WHAT THE MARKER MEANS. A shop can hold read_orders while Shopify still
// withholds order data: for a listed app, the protected-customer-data
// approval gates the Orders API server-side, and the ACCESS_DENIED it
// returns is a STATE, not a failure. The analytics ingest records that state
// on AnalyticsSourceState.lastError under SHOPIFY_PCD_PENDING_PREFIX, and
// the Analytics page renders it as a calm "pending approval, nothing needs
// doing here" banner instead of a red error.
//
// WHY THIS IS ITS OWN MODULE, and why it imports NOTHING but the Prisma
// client. Its other caller is ./../shop-settings.ts, which must clear the
// marker whenever the persisted Shopify grant changes. Importing the ingest
// job from there would close a cycle —
//   shop-settings -> analytics/ingest-job -> shopify/access-scopes ->
//   shop-settings
// — so the marker's constant and its clear live here, at the leaf, and
// ingest-job re-exports the prefix for its existing importers.
// -----------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";

/** Prefix that marks an AnalyticsSourceState.lastError as the PCD-pending
 *  STATE rather than a failure. Its text is internal classification and is
 *  never shown to a merchant — the loader reads the prefix and renders its
 *  own copy. */
export const SHOPIFY_PCD_PENDING_PREFIX = "SHOPIFY_PROTECTED_DATA_PENDING: ";

/**
 * Drop a PCD-pending marker for this shop, if one is stored.
 *
 * Scoped three ways on purpose: to the shop, to source SHOPIFY (Square has no
 * such state), and to lastError values carrying the prefix — a REAL ingest
 * error must survive untouched, because that one still needs its banner.
 *
 * Failures are swallowed. Every caller is doing something else that matters
 * (persisting a grant, running an ingest pass) and this is hygiene on their
 * write path: a marker that outlives its truth costs a wrong banner until the
 * next pass, whereas failing a scope persist over it costs the merchant their
 * inventory writes.
 */
export async function clearShopifyPcdMarker(
  shop: string,
  db: PrismaClient = prisma,
): Promise<void> {
  await db.analyticsSourceState
    .updateMany({
      where: {
        shop,
        source: "SHOPIFY",
        lastError: { startsWith: SHOPIFY_PCD_PENDING_PREFIX },
      },
      data: { lastError: null },
    })
    .catch(() => {});
}
