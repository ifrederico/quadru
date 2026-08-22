// -----------------------------------------------------------------------
// GDPR order-scoped redaction and disclosure for the Analytics ledger.
//
// Analytics v1 made Quadru a processor of Shopify ORDER data: every ingested
// sale becomes an AnalyticsSalesLine keyed by (shop, source, orderId, lineId)
// carrying quantity, money and product identity. That is exactly the data
// Shopify's compliance webhooks are about — "If your app has been granted
// access to the store's customer or order data, then it will receive a
// redaction request webhook with the resource IDs that you need to redact or
// delete" (https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance).
// So the customers/redact and customers/data_request handlers need a
// bounded, order-scoped way to erase and to enumerate those rows.
//
// WHY THIS IS ITS OWN MODULE RATHER THAN PART OF ingest-job.ts. ingest-job.ts
// is the ledger's writer, but importing it registers an ANALYTICS_INGEST sync
// handler and drags in the Shopify/Square clients — everything a compliance
// webhook must NOT pay for on a five-second budget. These two functions touch
// one Prisma model and nothing else, so the webhook route imports only them.
//
// SOURCE SCOPING IS THE SAFETY PROPERTY. The ledger interleaves SHOPIFY rows
// (orderId = "gid://shopify/Order/<id>", see analytics/shopify-ingest.ts) with
// SQUARE rows (orderId = an opaque Square order id). A Shopify redaction says
// nothing about Square's copy of a walk-in sale, and deleting a Square row
// because its id happened to collide would destroy data Shopify never asked
// about. Every statement here therefore pins `source: "SHOPIFY"`.
// -----------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";

/** Compliance payloads carry bare numeric order ids; the ledger stores the
 *  GraphQL global id the Admin API returned at ingest time. */
const SHOPIFY_ORDER_GID_PREFIX = "gid://shopify/Order/";

/** Compliance payloads are merchant-sized, not catalog-sized — Shopify sends
 *  the orders of ONE customer — but a long-tenured wholesale customer can
 *  still carry hundreds. Chunking keeps each statement's IN list bounded for
 *  the same reason ingest-job.ts chunks its per-page replace. */
const ORDER_CHUNK = 500;

/** Every stored spelling of one compliance order id, so the match does not
 *  depend on a historical ingest having normalized ids the way today's does.
 *  The GID is what analytics/shopify-ingest.ts actually persists (`orderId:
 *  order.id` from the Admin GraphQL response); the bare numeric form is the
 *  defensive second spelling, and it can only ever match a SHOPIFY row
 *  because every caller pins the source. */
export function toShopifyOrderIdCandidates(
  ordersFromPayload: readonly unknown[],
): string[] {
  const candidates = new Set<string>();
  for (const raw of ordersFromPayload) {
    if (typeof raw !== "number" && typeof raw !== "string") continue;
    const id = String(raw).trim();
    if (id.length === 0) continue;
    if (id.startsWith(SHOPIFY_ORDER_GID_PREFIX)) {
      candidates.add(id);
      candidates.add(id.slice(SHOPIFY_ORDER_GID_PREFIX.length));
    } else {
      candidates.add(`${SHOPIFY_ORDER_GID_PREFIX}${id}`);
      candidates.add(id);
    }
  }
  return [...candidates];
}

/** Erase the ledger rows for the orders a customers/redact payload names.
 *
 *  Idempotent by construction: a delete of rows that are already gone is a
 *  no-op returning 0, so Shopify's retries — and the redelivery that follows
 *  any non-2xx — cost one indexed statement and change nothing.
 *
 *  Each statement matches the leading (shop, source, orderId) columns of the
 *  @@unique([shop, source, orderId, lineId]) btree, so the planner resolves it
 *  as an index scan over the named orders rather than a sequential scan of the
 *  shop's whole ledger. tests/analytics-customer-redaction.postgres.test.ts
 *  asserts that against a live planner via EXPLAIN. */
export async function redactShopifyOrderLines(
  shop: string,
  ordersToRedact: readonly unknown[],
  db: PrismaClient = prisma,
): Promise<{ deleted: number; matchedOrderIds: string[] }> {
  const candidates = toShopifyOrderIdCandidates(ordersToRedact);
  if (candidates.length === 0) return { deleted: 0, matchedOrderIds: [] };

  // TOMBSTONE FIRST, DELETE SECOND — the order is the correctness proof.
  // Ingest replaces pages wholesale from a rolling re-read window, so a bare
  // delete races a pass already in flight. The pairing that closes the race:
  //
  //   * this function commits the tombstones BEFORE its delete;
  //   * ingest commits its rows, then sweeps against tombstones it reads
  //     AFTER that commit (sweepRedactedShopifyOrders, called at the end of
  //     every Shopify pass).
  //
  // Whichever side finishes second sees the other's committed work: rows
  // committed after our delete are caught by the ingest's own sweep (the
  // tombstone was committed before that sweep read), and rows committed
  // before our delete are caught right here. Either way the redaction sticks.
  for (let i = 0; i < candidates.length; i += ORDER_CHUNK) {
    await db.analyticsRedactedOrder.createMany({
      data: candidates
        .slice(i, i + ORDER_CHUNK)
        .map((orderId) => ({ shop, orderId })),
      skipDuplicates: true,
    });
  }

  let deleted = 0;
  for (let i = 0; i < candidates.length; i += ORDER_CHUNK) {
    const result = await db.analyticsSalesLine.deleteMany({
      where: {
        shop,
        source: "SHOPIFY",
        orderId: { in: candidates.slice(i, i + ORDER_CHUNK) },
      },
    });
    deleted += result.count;
  }
  return { deleted, matchedOrderIds: candidates };
}

export interface ShopifyOrderLineDisclosure {
  orderId: string;
  lineCount: number;
}

/** Enumerate what the ledger holds for the orders a customers/data_request
 *  payload names, so the operator can hand the store owner a real answer.
 *
 *  Counts only — the caller writes this to the log stream, and a log line is
 *  the wrong place to reproduce per-line money. The order ids plus the row
 *  counts are enough to locate the rows and to state honestly what exists. */
export async function summarizeShopifyOrderLines(
  shop: string,
  ordersRequested: readonly unknown[],
  db: PrismaClient = prisma,
): Promise<ShopifyOrderLineDisclosure[]> {
  const candidates = toShopifyOrderIdCandidates(ordersRequested);
  if (candidates.length === 0) return [];

  const disclosures: ShopifyOrderLineDisclosure[] = [];
  for (let i = 0; i < candidates.length; i += ORDER_CHUNK) {
    const groups = await db.analyticsSalesLine.groupBy({
      by: ["orderId"],
      where: {
        shop,
        source: "SHOPIFY",
        orderId: { in: candidates.slice(i, i + ORDER_CHUNK) },
      },
      _count: { _all: true },
    });
    for (const group of groups) {
      disclosures.push({
        orderId: group.orderId,
        lineCount: group._count._all,
      });
    }
  }
  return disclosures;
}

/** The ingest-side half of the redaction ordering proof (see
 *  redactShopifyOrderLines): called after a Shopify ingest pass has committed
 *  its pages, it deletes any ledger rows whose order was tombstoned — catching
 *  rows a concurrent pass re-inserted after the webhook's own delete ran. A
 *  shop with no tombstones pays one indexed read and nothing else. */
export async function sweepRedactedShopifyOrders(
  shop: string,
  db: PrismaClient = prisma,
): Promise<number> {
  const tombstones = await db.analyticsRedactedOrder.findMany({
    where: { shop },
    select: { orderId: true },
  });
  if (tombstones.length === 0) return 0;

  let deleted = 0;
  const ids = tombstones.map((row) => row.orderId);
  for (let i = 0; i < ids.length; i += ORDER_CHUNK) {
    const result = await db.analyticsSalesLine.deleteMany({
      where: {
        shop,
        source: "SHOPIFY",
        orderId: { in: ids.slice(i, i + ORDER_CHUNK) },
      },
    });
    deleted += result.count;
  }
  return deleted;
}
