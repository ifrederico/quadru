// -----------------------------------------------------------------------
// Historical idempotency-outcome repair REPORT — READ-ONLY (to-do.md P1-1.6).
//
// P1-1.3+ made every NEW outbound inventory write durable and verified: a clean
// provider response is the only SUCCESS, an ambiguous send is reconciled against
// the provider's own counts, and a reused idempotency key replays the original
// immutable request. But rows written BEFORE that machine existed can carry a
// SyncEvent SUCCESS that merely FOLLOWED an idempotency-related ERROR — the old
// substring flow treated an idempotent-replay rejection as a benign success, so
// such a SUCCESS is NOT proof the intended quantity landed.
//
// This module finds those suspect SUCCESS-after-idempotency-ERROR windows and,
// for each affected link, RE-READS both providers' current quantities so an
// operator can see whether the two sides now agree (CONVERGED) or still disagree
// (DIVERGENT, a real repair candidate). It is the focused sibling of the broad
// C0.2 inventory exposure audit and shares that audit's read-only AuditDataSource
// port verbatim — so, exactly as there, a write is not merely "not called" but
// STRUCTURALLY unreachable: the port exposes only reads. It NEVER reconciles,
// repairs, or writes; any actual repair is a separate, explicit, audited operator
// step that flows through the reviewed consent path (source of truth, mapped
// locations, baseline review, confirmation), never this tool.
//
// It fails CLOSED: a window whose landing cannot be determined — a link-less
// batch event, a missing link, an unmapped shop, or an incomplete provider read —
// is reported UNVERIFIABLE and marks the report incomplete, never silently
// treated as resolved.
// -----------------------------------------------------------------------

import { describeThrownSync } from "./error-detail";
import {
  findSuspiciousIdempotencyEvents,
  resolveAuthority,
  resolveShopifyRead,
  resolveSquareRead,
  type AuditLinkRow,
  type AuditShopRow,
  type GatheredSyncEvent,
  type HistoricalAuditDataSource,
  type ReadStatus,
  type ShopifyAvailableRead,
  type ShopifyReadResult,
  type SquareReadResult,
} from "./inventory-audit";

// -----------------------------------------------------------------------
// Report shape (the deterministic, fail-closed JSON the operator gets).
// -----------------------------------------------------------------------

/** The determined landing status of one suspect window.
 *  - CONVERGED    — both providers read OK and now report the SAME quantity, so
 *                   the two sides agree (the write landed or was later
 *                   reconciled). No repair indicated.
 *  - DIVERGENT    — both providers read OK but report DIFFERENT quantities: a
 *                   real repair candidate for the reviewed sync path.
 *  - UNVERIFIABLE — landing could not be determined (link-less batch event,
 *                   missing link, unmapped shop, or an incomplete read). Fails
 *                   the report closed. */
type RepairVerdict = "CONVERGED" | "DIVERGENT" | "UNVERIFIABLE";

export interface RepairFinding {
  errorEventId: string;
  successEventId: string;
  variantLinkId: string | null;
  direction: string;
  errorAt: string; // ISO, source: SyncEvent.createdAt
  successAt: string; // ISO
  errorMessage: string | null;
  // Live re-reads for the affected link (null when not read / not applicable).
  inventoryItemId: string | null;
  squareVariationId: string | null;
  lastSyncedQty: number | null;
  shopifyAvailable: number | null;
  shopifyReadStatus: ReadStatus;
  squareAvailable: number | null;
  squareReadStatus: ReadStatus;
  // Comparisons — null whenever a side is not "ok". Never rounded.
  shopifyVsSquare: number | null;
  verdict: RepairVerdict;
  // Why this window is UNVERIFIABLE, or the note for a determined verdict.
  note: string;
}

export interface RepairShopSummary {
  shop: string;
  authority: "SQUARE" | "SHOPIFY" | null;
  authorityRaw: string | null;
  mappingComplete: boolean;
  counts: {
    suspiciousWindows: number;
    converged: number;
    divergent: number;
    unverifiable: number;
  };
  findings: RepairFinding[];
  complete: boolean;
  warnings: string[];
  errors: string[];
}

export interface IdempotencyRepairReport {
  version: 1;
  // Report mode is a first-class, machine-readable assertion that this run made
  // NO writes. A repair-execution mode does not exist in this tool.
  mode: "report";
  generatedAt: string | null; // injected; deterministic, never Date.now()
  apiVersion: string; // Shopify Admin API version the reads targeted
  sources: {
    shopify: string;
    square: string;
    database: string;
  };
  complete: boolean; // false if any shop is incomplete or gathering failed
  totals: {
    shops: number;
    suspiciousWindows: number;
    converged: number;
    divergent: number;
    unverifiable: number;
  };
  shops: RepairShopSummary[];
  errors: string[];
}

const SOURCE_PROVENANCE = {
  shopify:
    "Shopify Admin GraphQL: inventoryItem.inventoryLevel.quantities(available) at the mapped location (query only)",
  square:
    "Square BatchRetrieveInventoryCounts: IN_STOCK quantity at the mapped location (non-mutating retrieve)",
  database:
    "Prisma reads: ShopSettings, VariantLink, SquareLocation, SyncEvent (findSuspiciousIdempotencyEvents)",
} as const;

// -----------------------------------------------------------------------
// Pure builder inputs — what the orchestrator assembles from the port, with
// reads already resolved. The pure builder turns this into the report.
// -----------------------------------------------------------------------

/** A re-read for one affected link, resolved to a read status by the SAME
 *  resolvers the C0.2 exposure audit uses (inventory-audit.ts). The Shopify
 *  result carries Shopify's `tracked` flag with it; the findings below do not
 *  render it yet, but keeping one result shape is what stops the two reports
 *  from drifting apart on what "missing" means. */
export interface GatheredRepairLink {
  variantLinkId: string;
  inventoryItemId: string | null;
  squareVariationId: string;
  lastSyncedQty: number | null;
  shopify: ShopifyReadResult;
  square: SquareReadResult;
}

export interface GatheredRepairShop {
  shop: string;
  authorityRaw: string | null;
  mappingComplete: boolean;
  suspiciousEvents: GatheredSyncEvent[];
  // Re-read results keyed by variantLinkId, for the AFFECTED links only.
  links: Record<string, GatheredRepairLink>;
  readErrors: string[];
}

export interface RepairInput {
  generatedAt: string | null;
  apiVersion: string;
  shops: GatheredRepairShop[];
  /** Fatal gathering errors (e.g., the shop enumeration itself failed). */
  errors?: string[];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Not `String(error)`: the re-reads this wraps go through the Shopify admin
// client, which throws a bare Response for a dead offline token, and
// "[object Response]" in an UNVERIFIABLE row tells the operator nothing about
// why the window could not be verified. describeThrownSync keeps the status.
function toMessage(error: unknown): string {
  return describeThrownSync(error);
}

// -----------------------------------------------------------------------
// Pure classifiers — exported for direct unit testing.
// -----------------------------------------------------------------------

/**
 * Classify one suspect window against the re-read providers. Fails CLOSED: any
 * situation where landing cannot be proven (no link identity, a missing link, an
 * unmapped shop, or an incomplete read) is UNVERIFIABLE, never a silent pass.
 */
export function buildRepairFinding(
  window: {
    errorEventId: string;
    successEventId: string;
    variantLinkId: string | null;
    direction: string;
    errorAt: string;
    successAt: string;
    errorMessage: string | null;
  },
  ctx: {
    mappingComplete: boolean;
    link: GatheredRepairLink | undefined;
  },
): RepairFinding {
  const base: RepairFinding = {
    errorEventId: window.errorEventId,
    successEventId: window.successEventId,
    variantLinkId: window.variantLinkId,
    direction: window.direction,
    errorAt: window.errorAt,
    successAt: window.successAt,
    errorMessage: window.errorMessage,
    inventoryItemId: ctx.link?.inventoryItemId ?? null,
    squareVariationId: ctx.link?.squareVariationId ?? null,
    lastSyncedQty: ctx.link?.lastSyncedQty ?? null,
    shopifyAvailable: null,
    shopifyReadStatus: "skipped",
    squareAvailable: null,
    squareReadStatus: "skipped",
    shopifyVsSquare: null,
    verdict: "UNVERIFIABLE",
    note: "",
  };

  // A link-less batch event carries no single provider identity to re-read, so a
  // per-link landing check is impossible — fail closed.
  if (window.variantLinkId == null) {
    return {
      ...base,
      note: "link-less batch event: no single provider identity to re-read; verify via the full exposure audit",
    };
  }
  if (!ctx.link) {
    return {
      ...base,
      note: "affected link no longer exists; cannot re-read providers",
    };
  }
  if (!ctx.mappingComplete) {
    return {
      ...base,
      note: "shop mapping incomplete (a Shopify and Square location are not both mapped); provider comparison skipped",
    };
  }

  const shopifyAvailable =
    ctx.link.shopify.status === "ok" ? ctx.link.shopify.available : null;
  const squareAvailable =
    ctx.link.square.status === "ok" ? ctx.link.square.available : null;
  const shopifyVsSquare =
    shopifyAvailable != null && squareAvailable != null
      ? shopifyAvailable - squareAvailable
      : null;

  const withReads: RepairFinding = {
    ...base,
    shopifyAvailable,
    shopifyReadStatus: ctx.link.shopify.status,
    squareAvailable,
    squareReadStatus: ctx.link.square.status,
    shopifyVsSquare,
  };

  // An incomplete read on either side means we cannot compare — fail closed.
  if (ctx.link.shopify.status !== "ok" || ctx.link.square.status !== "ok") {
    return {
      ...withReads,
      verdict: "UNVERIFIABLE",
      note: `incomplete read (shopify:${ctx.link.shopify.status}, square:${ctx.link.square.status}); landing undetermined`,
    };
  }

  // Both sides read OK. Never rounds — a fractional Square delta stays visible.
  if (shopifyVsSquare === 0) {
    return {
      ...withReads,
      verdict: "CONVERGED",
      note: "both providers now report the same quantity; the write landed or was later reconciled. No repair indicated.",
    };
  }
  return {
    ...withReads,
    verdict: "DIVERGENT",
    note: "providers disagree after a SUCCESS that followed an idempotency-related ERROR — a repair candidate. Repair ONLY through the reviewed sync path (source of truth, mapped locations, baseline review, confirmation), never this read-only tool.",
  };
}

/** Pure: per-shop summary. Deterministic — findings sorted by successAt then id. */
export function buildRepairShopSummary(
  shop: GatheredRepairShop,
): RepairShopSummary {
  const { authority, error: authorityError } = resolveAuthority(
    shop.authorityRaw,
  );

  const windows = findSuspiciousIdempotencyEvents(shop.suspiciousEvents);
  const findings = windows
    .map((window) =>
      buildRepairFinding(window, {
        mappingComplete: shop.mappingComplete,
        link:
          window.variantLinkId != null
            ? shop.links[window.variantLinkId]
            : undefined,
      }),
    )
    .sort(
      (a, b) =>
        cmp(a.successAt, b.successAt) ||
        cmp(a.successEventId, b.successEventId),
    );

  const counts = {
    suspiciousWindows: findings.length,
    converged: findings.filter((f) => f.verdict === "CONVERGED").length,
    divergent: findings.filter((f) => f.verdict === "DIVERGENT").length,
    unverifiable: findings.filter((f) => f.verdict === "UNVERIFIABLE").length,
  };

  const warnings: string[] = [];
  if (counts.divergent > 0) {
    warnings.push(
      `${counts.divergent} window(s) DIVERGENT — providers disagree; a repair candidate`,
    );
  }
  if (counts.unverifiable > 0) {
    warnings.push(`${counts.unverifiable} window(s) could not be verified`);
  }

  const errors = authorityError
    ? [...shop.readErrors, authorityError]
    : shop.readErrors;

  // Fail closed: a shop is complete only when nothing failed (reads AND
  // authority) and EVERY suspect window resolved to a determined verdict
  // (CONVERGED or DIVERGENT). An UNVERIFIABLE window keeps the shop incomplete.
  const complete = errors.length === 0 && counts.unverifiable === 0;

  return {
    shop: shop.shop,
    authority,
    authorityRaw: shop.authorityRaw,
    mappingComplete: shop.mappingComplete,
    counts,
    findings,
    complete,
    warnings,
    errors,
  };
}

/** Pure: assemble the whole deterministic report from gathered data. */
export function buildIdempotencyRepairReport(
  input: RepairInput,
): IdempotencyRepairReport {
  const fatalErrors = input.errors ?? [];
  const shops = input.shops
    .map(buildRepairShopSummary)
    .sort((a, b) => cmp(a.shop, b.shop));

  const totals = {
    shops: shops.length,
    suspiciousWindows: shops.reduce(
      (sum, s) => sum + s.counts.suspiciousWindows,
      0,
    ),
    converged: shops.reduce((sum, s) => sum + s.counts.converged, 0),
    divergent: shops.reduce((sum, s) => sum + s.counts.divergent, 0),
    unverifiable: shops.reduce((sum, s) => sum + s.counts.unverifiable, 0),
  };

  const complete = fatalErrors.length === 0 && shops.every((s) => s.complete);

  return {
    version: 1,
    mode: "report",
    generatedAt: input.generatedAt,
    apiVersion: input.apiVersion,
    sources: { ...SOURCE_PROVENANCE },
    complete,
    totals,
    shops,
    errors: fatalErrors,
  };
}

// -----------------------------------------------------------------------
// Orchestrator — the only impure part, and even here every effect is a READ
// through the injected port. It re-reads providers ONLY for the links a suspect
// window actually touches, and catches at each step so a failed read makes the
// affected scope incomplete instead of throwing the whole run away.
//
// Deliberately NOT the exposure audit's gatherShop: that one reads every link,
// and the Square location list, unconditionally. This one derives the suspect
// windows FIRST and makes zero provider IO when there are none — the whole
// point of the focused tool. What the two do share, because it is the same
// judgement about the same reads, is how a raw provider response becomes a
// ReadStatus: resolveShopifyRead / resolveSquareRead are imported, not copied.
// -----------------------------------------------------------------------

async function gatherShop(
  source: HistoricalAuditDataSource,
  row: AuditShopRow,
): Promise<GatheredRepairShop> {
  const readErrors: string[] = [];
  const mappingComplete = Boolean(
    row.shopifyLocationGid && row.squareSyncLocationId,
  );

  let eventRows: GatheredSyncEvent[] = [];
  try {
    const raw = await source.listSyncEvents(row.shop);
    eventRows = raw.map((event) => ({
      id: event.id,
      direction: event.direction,
      status: event.status,
      variantLinkId: event.variantLinkId,
      error: event.error,
      createdAt: event.createdAt.toISOString(),
    }));
  } catch (error) {
    readErrors.push(`sync-events: ${toMessage(error)}`);
  }

  // The suspect windows drive everything: with none, we make ZERO provider IO —
  // this tool is focused on the SUCCESS-after-idempotency-ERROR history, not a
  // full sweep (that is the exposure audit's job).
  const windows = findSuspiciousIdempotencyEvents(eventRows);
  const affectedLinkIds = new Set<string>();
  for (const window of windows) {
    if (window.variantLinkId != null) affectedLinkIds.add(window.variantLinkId);
  }

  const links: Record<string, GatheredRepairLink> = {};
  if (affectedLinkIds.size > 0) {
    let allLinks: AuditLinkRow[] = [];
    try {
      allLinks = await source.listLinks(row.shop);
    } catch (error) {
      readErrors.push(`links: ${toMessage(error)}`);
    }
    const affected = allLinks.filter((l) =>
      affectedLinkIds.has(l.variantLinkId),
    );

    let shopifyReads = new Map<string, ShopifyAvailableRead>();
    let shopifyFailed = false;
    let squareReads = new Map<string, number>();
    let squareFailed = false;

    if (mappingComplete && affected.length > 0) {
      const inventoryItemIds = affected
        .map((l) => l.inventoryItemId)
        .filter((id): id is string => Boolean(id));
      if (inventoryItemIds.length > 0) {
        try {
          shopifyReads = await source.readShopifyAvailable(
            row.shop,
            inventoryItemIds,
            row.shopifyLocationGid as string,
          );
        } catch (error) {
          shopifyFailed = true;
          readErrors.push(`shopify-inventory: ${toMessage(error)}`);
        }
      }

      const variationIds = affected.map((l) => l.squareVariationId);
      try {
        squareReads = await source.readSquareAvailable(
          row.shop,
          variationIds,
          row.squareSyncLocationId as string,
        );
      } catch (error) {
        squareFailed = true;
        readErrors.push(`square-inventory: ${toMessage(error)}`);
      }
    }

    for (const link of affected) {
      links[link.variantLinkId] = {
        variantLinkId: link.variantLinkId,
        inventoryItemId: link.inventoryItemId,
        squareVariationId: link.squareVariationId,
        lastSyncedQty: link.lastSyncedQty,
        shopify: resolveShopifyRead(link, {
          mappingComplete,
          failed: shopifyFailed,
          reads: shopifyReads,
        }),
        square: resolveSquareRead(link, {
          mappingComplete,
          failed: squareFailed,
          reads: squareReads,
        }),
      };
    }
  }

  return {
    shop: row.shop,
    authorityRaw: row.inventoryAuthority,
    mappingComplete,
    suspiciousEvents: eventRows,
    links,
    readErrors,
  };
}

/**
 * Run the read-only idempotency-repair report against an injected source. Never
 * writes, never throws for an expected read failure (those become per-shop
 * `errors` and the report is marked incomplete). `generatedAt` and `apiVersion`
 * are injected so the output is deterministic and provenance-stamped.
 */
export async function runIdempotencyRepairReport(
  source: HistoricalAuditDataSource,
  options: { generatedAt?: string | null; apiVersion: string },
): Promise<IdempotencyRepairReport> {
  const generatedAt = options.generatedAt ?? null;

  let shopRows: AuditShopRow[];
  try {
    shopRows = await source.listShopsWithSyncHistory();
  } catch (error) {
    // Fail closed at the very top: without the shop list the report is
    // explicitly incomplete, never a misleading empty success.
    return buildIdempotencyRepairReport({
      generatedAt,
      apiVersion: options.apiVersion,
      shops: [],
      errors: [`list-shops: ${toMessage(error)}`],
    });
  }

  const shops: GatheredRepairShop[] = [];
  for (const row of shopRows) {
    shops.push(await gatherShop(source, row));
  }

  return buildIdempotencyRepairReport({
    generatedAt,
    apiVersion: options.apiVersion,
    shops,
  });
}

/**
 * The exit code a CLI wrapper should use, a superset of the C0.2 convention:
 *  - 1 when the report is INCOMPLETE (fail closed) — a read failed, a mapping is
 *    missing, or a window could not be verified;
 *  - 2 when the report is complete but at least one window is DIVERGENT (a real
 *    repair candidate an operator must act on through the reviewed path);
 *  - 0 when the report is complete and every window CONVERGED (or there were no
 *    suspect windows at all).
 * Both non-zero codes satisfy "nonzero exit on an incomplete report"; the split
 * lets a wrapper distinguish "couldn't tell" from "found repairs needed".
 */
export function repairExitCode(report: IdempotencyRepairReport): 0 | 1 | 2 {
  if (!report.complete) return 1;
  return report.totals.divergent > 0 ? 2 : 0;
}
