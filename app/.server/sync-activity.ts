import prisma from "../db.server";

// The sync audit trail, paged for Home's compact activity table: what the
// engine changed (or failed, or conflicted), in which direction, and when —
// the "what did the app do to my numbers" answer competitors leave
// merchants guessing about. Reads only local tables; no API calls.

// Errors are stored verbatim (Square/Shopify payloads included) but a table
// cell only needs enough to recognize the failure; the table is a summary,
// not a log viewer.
const ERROR_DISPLAY_LIMIT = 200;

export interface SyncActivityRow {
  id: string;
  direction: string;
  status: string;
  label: string;
  sku: string | null;
  fromQty: number | null;
  toQty: number | null;
  delta: number | null;
  error: string | null;
  createdAt: string;
}

export interface SyncActivityPage {
  page: number;
  hasNextPage: boolean;
  events: SyncActivityRow[];
}

export async function loadSyncActivityPage(
  shop: string,
  page: number,
  pageSize: number,
): Promise<SyncActivityPage> {
  // take + 1 peeks at the next page so pagination needs no count query.
  const rows = await prisma.syncEvent.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * pageSize,
    take: pageSize + 1,
  });
  const hasNextPage = rows.length > pageSize;
  const events = rows.slice(0, pageSize);

  // Product labels come from the local Square cache — the variation id is
  // the only identity a SyncEvent carries. A variation that has left the
  // cache (deleted in Square) keeps its row; the quantities are still the
  // history that happened.
  const variationIds = [
    ...new Set(
      events
        .map((event) => event.squareVariationId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const variations =
    variationIds.length > 0
      ? await prisma.squareVariation.findMany({
          where: { shop, squareVariationId: { in: variationIds } },
          select: {
            squareVariationId: true,
            name: true,
            sku: true,
            item: { select: { name: true } },
          },
        })
      : [];
  const displayByVariationId = new Map(
    variations.map((variation) => [
      variation.squareVariationId,
      {
        label:
          variation.name && variation.name !== "Regular"
            ? `${variation.item.name} — ${variation.name}`
            : variation.item.name,
        sku: variation.sku,
      },
    ]),
  );

  return {
    page,
    hasNextPage,
    events: events.map((event) => {
      const display = event.squareVariationId
        ? displayByVariationId.get(event.squareVariationId)
        : undefined;
      // Batch rows (one per reconcile/push batch, no variation id) read as
      // the operation; per-variant rows read as the product.
      const label =
        display?.label ??
        (event.squareVariationId
          ? "Product no longer in Square cache"
          : event.direction === "RECONCILE"
            ? "Inventory check"
            : "Inventory push");
      return {
        id: event.id,
        direction: event.direction,
        status: event.status,
        label,
        sku: display?.sku ?? null,
        fromQty: event.fromQty,
        toQty: event.toQty,
        delta: event.delta,
        error:
          event.error && event.error.length > ERROR_DISPLAY_LIMIT
            ? `${event.error.slice(0, ERROR_DISPLAY_LIMIT)}…`
            : event.error,
        createdAt: event.createdAt.toISOString(),
      };
    }),
  };
}
