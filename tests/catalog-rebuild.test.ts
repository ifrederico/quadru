import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  buildComparisonContext,
  clearVariantSweepCache,
  comparisonContextRetention,
  getComparisonContext,
  getVariantSweep,
  storeFreshSweep,
  sweepCacheRetention,
  type SquareItemSummary,
} from "../app/.server/catalog-compare";
import {
  CATALOG_REBUILD_FAILURE_COOLDOWN_MS,
  CATALOG_REBUILD_JOB,
  enqueueCatalogRebuild,
} from "../app/.server/catalog-rebuild";
import { runCatalogRebuildJob } from "../app/.server/catalog-rebuild-job";
import type {
  AdminGraphqlClient,
  SweepVariantRow,
  VariantSweep,
} from "../app/.server/shopify-products";
import {
  SHOPIFY_FRESH_MS as SHOPIFY_SWEEP_FRESH_MS,
  queueSidekickShopifyIndexRebuild,
} from "../app/.server/sidekick-read-model";
import type { SidekickIndexRebuildTiming } from "../app/.server/sidekick-read-model";
import type { LeasedSyncJob, SyncJobContext } from "../app/.server/sync-jobs";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

// Let a fire-and-forget enqueue's promise chain (findFirst → create) settle.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// Any real crawl through this admin fails the test: cold page requests must not
// touch the Admin API (P2-8.3). getVariantSweep no longer takes a client at all,
// so this now guards the one caller that still does, getComparisonContext.
const throwingAdmin = {
  graphql: async () => {
    throw new Error("the comparison context must not crawl Shopify in-request");
  },
} as unknown as AdminGraphqlClient;

function row(sku: string): SweepVariantRow {
  return {
    variantId: `variant-${sku}`,
    variantTitle: null,
    sku,
    priceCents: 1000,
    inventoryQuantity: 3,
    productId: `product-${sku}`,
    productTitle: sku,
    productStatus: "ACTIVE",
    productType: null,
    productTotalInventory: 3,
    productCreatedAtMs: null,
    productUpdatedAtMs: null,
    variantImageUrl: null,
    productImageUrl: null,
  };
}

function snapshotRow(overrides: Partial<VariantSweep>, snapshotAt: Date) {
  return {
    variants: [row("A")],
    shopCurrency: "USD",
    partial: false,
    snapshotAt,
    ...overrides,
  };
}

// The index rebuild's timings are only ever logged, so tests that do not assert
// on them hand back zeroes rather than repeating the shape at every call site.
const noTiming: SidekickIndexRebuildTiming = { stageMs: 0, flipMs: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  clearVariantSweepCache();
});

describe("getVariantSweep cold behavior (P2-8.3)", () => {
  it("serves an empty, syncing placeholder and queues a rebuild when nothing is cached", async () => {
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    db.syncJob.findFirst.mockResolvedValue(null);

    const sweep = await getVariantSweep(SHOP);

    expect(sweep.variants).toHaveLength(0);
    expect(sweep.syncing).toBe(true);
    expect(sweep.snapshotAt ?? null).toBeNull();
    // Fire-and-forget enqueue; let its promise chain settle.
    await flush();
    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
    expect(db.syncJob.create.mock.calls[0][0].data.type).toBe(
      CATALOG_REBUILD_JOB,
    );
  });

  it("serves a FRESH durable snapshot without queuing a rebuild", async () => {
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(
      snapshotRow({ variants: [row("A"), row("B")] }, new Date()),
    );

    const sweep = await getVariantSweep(SHOP);

    expect(sweep.variants.map((v) => v.sku)).toEqual(["A", "B"]);
    expect(sweep.syncing).toBe(false);
    await flush();
    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("serves a STALE durable snapshot AND queues a rebuild", async () => {
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(
      snapshotRow({ variants: [row("A")] }, new Date(Date.now() - 5 * 60_000)),
    );
    db.syncJob.findFirst.mockResolvedValue(null);

    const sweep = await getVariantSweep(SHOP);

    expect(sweep.variants.map((v) => v.sku)).toEqual(["A"]);
    expect(sweep.syncing).toBe(true);
    await flush();
    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
  });

  it("serves a warm in-memory sweep without reading the durable snapshot", async () => {
    storeFreshSweep(
      SHOP,
      { variants: [row("W")], shopCurrency: "USD", partial: false },
      new Date(),
    );

    const sweep = await getVariantSweep(SHOP);

    expect(sweep.variants.map((v) => v.sku)).toEqual(["W"]);
    expect(sweep.syncing).toBe(false);
    expect(db.shopifyCatalogSnapshot.findUnique).not.toHaveBeenCalled();
  });
});

describe("the in-memory sweep cache is bounded (to-do.md P2-10.5)", () => {
  // SWEEP_TTL_MS decides FRESHNESS, never RESIDENCY. Before the cap, an entry
  // for a shop that loaded Catalog once and never came back was never dropped,
  // so the resident cost was (shops seen since boot) x (that shop's whole sweep
  // as live JS objects) for the life of the process. On a single-process deploy
  // under systemd MemoryMax=512M that is not a slow page, it is an OOM restart
  // that takes webhook ingestion and inventory sync down for every merchant.
  //
  // Deliberately expressed as "the map does not grow without bound" and "the
  // shop still in use survives", not as an assertion on the exact cap: the
  // number is a working-set judgement that should be free to move, while both
  // of these properties must hold at any value.
  const shopN = (n: number) => `bounded-${n}.myshopify.com`;

  function storeSweepFor(shop: string, skus: string[]): void {
    storeFreshSweep(
      shop,
      { variants: skus.map(row), shopCurrency: "USD", partial: false },
      new Date(),
    );
  }

  it("evicts least-recently-used shops instead of retaining every shop seen since boot", () => {
    // Far more shops than any sane cap, all stored, none re-read.
    for (let n = 0; n < 200; n += 1) storeSweepFor(shopN(n), ["A", "B"]);

    const retained = sweepCacheRetention();
    expect(retained.shops).toBeLessThan(200);
    // Two variants per shop, so the reported variant total has to track the
    // shops actually retained. This is the number that converts to bytes.
    expect(retained.variants).toBe(retained.shops * 2);
  });

  it("keeps the shop that is still being read and drops the one that is not", async () => {
    // Fill past the cap once so eviction is live, then establish a clear
    // recency order: `busy` is read on every round, `idle` is never touched
    // again after it is stored.
    const busy = "busy.myshopify.com";
    const idle = "idle.myshopify.com";
    storeSweepFor(idle, ["IDLE"]);
    storeSweepFor(busy, ["BUSY"]);

    for (let n = 0; n < 50; n += 1) {
      storeSweepFor(shopN(1_000 + n), ["X"]);
      // A read through the public path is what marks `busy` recently used.
      await getVariantSweep(busy);
    }

    // `busy` is served from memory: no durable-snapshot read, still its rows.
    db.shopifyCatalogSnapshot.findUnique.mockClear();
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    const kept = await getVariantSweep(busy);
    expect(kept.variants.map((v) => v.sku)).toEqual(["BUSY"]);
    expect(db.shopifyCatalogSnapshot.findUnique).not.toHaveBeenCalled();

    // `idle` was evicted, so it falls through to the durable snapshot. That is
    // what makes a cap this small safe: an eviction costs one snapshot read,
    // never a Shopify crawl.
    db.syncJob.findFirst.mockResolvedValue(null);
    const evicted = await getVariantSweep(idle);
    expect(db.shopifyCatalogSnapshot.findUnique).toHaveBeenCalled();
    expect(evicted.variants).toHaveLength(0);
  });

  // THE SECOND MAP, which the LRU above only APPEARED to cover.
  //
  // comparisonContextCache is bounded by riding along with the sweep cache:
  // writeSweepEntry deletes an evicted shop's context. That argument has a hole
  // in it, because the cold PLACEHOLDER branch of getVariantSweep returns
  // WITHOUT calling writeSweepEntry at all, while getComparisonContext used to
  // cache the derived context unconditionally. A placeholder shop's context was
  // therefore in the context map and NOT in the sweep map: it could never be the
  // LRU victim, and COMPARISON_CONTEXT_TTL_MS only made it stale, never absent.
  //
  // And placeholder shops are not rare in the shape this branch created. A shop
  // whose first rebuild dead-letters takes that branch on EVERY Catalog load for
  // a whole CATALOG_REBUILD_FAILURE_COOLDOWN_MS window at a time, indefinitely
  // if the failure is permanent. The entries are not small either: a placeholder
  // context still carries onlySquare (one summary per Square item),
  // squareRuleCovered and the rules.
  it("does not retain a context for every placeholder shop that ever loaded Catalog", async () => {
    // No durable snapshot anywhere, so every one of these takes the cold
    // placeholder branch: empty sweep, nothing written to the sweep cache.
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    db.syncJob.findFirst.mockResolvedValue(null);

    for (let n = 0; n < 200; n += 1) {
      await getComparisonContext(throwingAdmin, shopN(2_000 + n));
    }

    // The sweep cache confirms the premise: none of these shops is in it, so
    // nothing could ever evict a context cached against them.
    expect(sweepCacheRetention().shops).toBe(0);
    expect(comparisonContextRetention().shops).toBe(0);
  });

  it("still caches the context of a shop whose sweep the LRU can evict", async () => {
    // The other side of the same rule, so "bounded" cannot be satisfied by
    // caching nothing. A shop with a real sweep IS cached, and IS reclaimed when
    // that sweep is evicted, which is the invariant the placeholder rule exists
    // to preserve.
    storeSweepFor("real.myshopify.com", ["REAL"]);

    await getComparisonContext(throwingAdmin, "real.myshopify.com");
    expect(comparisonContextRetention().shops).toBe(1);

    // Push it out of the sweep cache; the context goes with it.
    for (let n = 0; n < 50; n += 1) storeSweepFor(shopN(3_000 + n), ["X"]);
    expect(comparisonContextRetention().shops).toBe(0);
  });

  // THE HOLE THE PLACEHOLDER RULE DID NOT COVER (to-do.md P2-10.5).
  //
  // The residency argument was "every cached context has a sweep entry behind it,
  // and writeSweepEntry evicts both". That holds WITHIN one request and fails
  // ACROSS concurrent ones, which is the only way this map is ever written:
  //
  //   shop A's load writes A's sweep entry, then awaits hundreds of milliseconds
  //   of I/O (loadSquareItemSummaries, listPlatformRules, productLink.findMany,
  //   loadInventoryScope). During that window other shops load Catalog and push A
  //   out of sweepCache; their comparisonContextCache.delete(A) does NOTHING,
  //   because A's context has not been written yet. Then A's set() runs, and A
  //   holds a context with no sweep behind it: never an LRU victim, and the TTL
  //   governs freshness rather than residency.
  //
  // These are not placeholder contexts, so the placeholder rule never applied,
  // and they are not small: a real context carries a summary per Shopify variant
  // up to the full ceiling, so each orphan is megabytes.
  it("does not orphan a context whose sweep was evicted while its own load was still in flight", async () => {
    const ORPHANS = 40;
    // Hold every load open at the same await the real one spends its time in,
    // then release it AFTER the sweep behind it has been evicted.
    let release: (() => void) | undefined;
    db.productLink.findMany.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );

    for (let n = 0; n < ORPHANS; n += 1) {
      const shop = `orphan-${n}.myshopify.com`;
      // A REAL sweep, so this is not the placeholder path: the context will be
      // cached, and on the old rule it was cached with nothing able to evict it.
      storeSweepFor(shop, ["ORPHAN"]);
      const pending = getComparisonContext(throwingAdmin, shop);
      // Let the load reach the productLink read and park there.
      await flush();
      // Concurrent Catalog loads for other shops push this shop's sweep out
      // while its context write has not happened yet.
      for (let m = 0; m < 12; m += 1) {
        storeSweepFor(`evictor-${n}-${m}.myshopify.com`, ["X"]);
      }
      release?.();
      await pending;
    }

    // Bounded by its OWN cap now, rather than by a map it is not written in step
    // with. Deliberately asserted as "does not grow with the number of loads"
    // rather than against the exact cap, which is a working-set judgement that
    // should be free to move.
    expect(comparisonContextRetention().shops).toBeLessThan(ORPHANS);
  });
});

describe("buildComparisonContext with a syncing placeholder", () => {
  const squareItem: SquareItemSummary = {
    id: "sq-row-1",
    squareItemId: "sq-item-1",
    name: "Only in Square",
    status: "ACTIVE",
    imageUrl: null,
    priceMinCents: 1000,
    priceMaxCents: 1000,
    hasVariablePrice: false,
    currency: "USD",
    inventoryTotal: 5,
    skus: ["SQ-1"],
    variations: [],
    createdAtMs: Date.now(),
    sourceUpdatedAtMs: null,
  };

  it("does NOT classify Square items as Square-only while the catalog is still loading", () => {
    // Empty sweep that was never crawled (snapshotAt null, syncing) — "unknown",
    // not "the store has no products".
    const context = buildComparisonContext(
      {
        variants: [],
        shopCurrency: "USD",
        partial: false,
        snapshotAt: null,
        syncing: true,
      },
      [squareItem],
    );

    expect(context.onlySquare).toHaveLength(0);
    expect(context.stats.onlySquare).toBe(0);
    expect(context.sweepSyncing).toBe(true);
    expect(context.sweepSnapshotAt).toBeNull();
  });

  it("DOES classify Square-only items against a genuinely empty crawled store", () => {
    // Crawled and empty: snapshotAt set, not syncing — the store really has no
    // Shopify products, so the Square item is legitimately Square-only.
    const at = new Date();
    const context = buildComparisonContext(
      {
        variants: [],
        shopCurrency: "USD",
        partial: false,
        snapshotAt: at,
        syncing: false,
      },
      [squareItem],
    );

    expect(context.onlySquare).toHaveLength(1);
    expect(context.stats.onlySquare).toBe(1);
    expect(context.sweepSnapshotAt).toBe(at);
  });
});

describe("enqueueCatalogRebuild", () => {
  it("dedupes against an already-active rebuild instead of queuing a second crawl", async () => {
    db.syncJob.findFirst.mockResolvedValue({ id: "job-existing" });

    const result = await enqueueCatalogRebuild(SHOP);

    expect(result).toEqual({
      id: "job-existing",
      isDuplicate: true,
      deferredByRecentFailure: false,
    });
    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("queues a fresh timestamped job when none is active", async () => {
    db.syncJob.findFirst.mockResolvedValue(null);
    const now = new Date("2026-07-24T12:00:00Z");

    const result = await enqueueCatalogRebuild(SHOP, () => now);

    expect(result.isDuplicate).toBe(false);
    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
    const data = db.syncJob.create.mock.calls[0][0].data;
    expect(data.type).toBe(CATALOG_REBUILD_JOB);
    expect(data.idempotencyKey).toBe(`catalog-rebuild:${now.getTime()}`);
    // A rebuild is NOT consent-gated: no reviewed context is frozen on it.
    expect(data.reviewedAuthority ?? null).toBeNull();
    expect(data.reviewedSquareLocationId ?? null).toBeNull();
    expect(data.squareConnectionGeneration ?? null).toBeNull();
  });

  it("asks only about DEAD_LETTER rows, so a COMPLETED rebuild never blocks the next one", async () => {
    scriptQueue({});

    await enqueueCatalogRebuild(SHOP);

    // Two lookups inside the admission transaction: the active-slot one and the
    // failure-cooldown one. The cooldown must never see a COMPLETED row, or a
    // shop whose rebuild WORKED would stop refreshing on its normal TTL.
    const statuses = db.syncJob.findFirst.mock.calls.map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (call: any) => call[0]?.where?.status,
    );
    expect(statuses).toContainEqual("DEAD_LETTER");
    expect(statuses).not.toContainEqual("COMPLETED");
    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
  });
});

// Script the two findFirst lookups the admission gate makes, which the shared
// Prisma mock cannot tell apart on its own.
function scriptQueue(rows: {
  active?: Record<string, unknown> | null;
  deadLetter?: Record<string, unknown> | null;
}): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db.syncJob.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.status === "DEAD_LETTER") return rows.deadLetter ?? null;
    return rows.active ?? null;
  });
}

function deadLetteredRebuild(finishedAt: Date) {
  return {
    id: "job-dead",
    type: CATALOG_REBUILD_JOB,
    shop: SHOP,
    idempotencyKey: "catalog-rebuild:1",
    status: "DEAD_LETTER",
    attempts: 5,
    finishedAt,
    updatedAt: finishedAt,
  };
}

describe("the perpetual crawl loop (to-do.md P2-10.5)", () => {
  // The cycle in full. Every step is individually correct, which is why it
  // survived three passes:
  //
  //   page load → sweep not recent → enqueue → crawl 100 throttled pages →
  //   the flip fails → shopifySweptAt never advances → the queue retries the
  //   WHOLE crawl to exhaustion and dead-letters → a DEAD_LETTER row holds no
  //   admission slot → the next page load enqueues the whole thing again.
  //
  // Nothing in it converges, because the signal that decides whether to re-crawl
  // is written by the step that failed.
  it("does not enqueue another crawl on the page load after a rebuild dead-lettered", async () => {
    // PAGE LOAD 1. Cold index, nothing queued, nothing failed: a crawl is
    // queued, exactly as it should be.
    db.sidekickReadState.findUnique.mockResolvedValue(null);
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    scriptQueue({});

    await queueSidekickShopifyIndexRebuild(SHOP);
    expect(db.syncJob.create).toHaveBeenCalledTimes(1);

    // THE REBUILD RUNS AND ITS FLIP FAILS. The crawl and the durable snapshot
    // both succeed; only replaceSidekickShopifyIndex throws, which is what a
    // P2028 on a 25,000-row flip looks like from here.
    const { ctx } = context(leasedJob());
    await expect(
      runCatalogRebuildJob(ctx, {
        sweep: async () => ({
          variants: [row("A")],
          shopCurrency: "USD",
          partial: false,
        }),
        persistSnapshot: async () => true,
        storeSweep: vi.fn(),
        rebuildSidekickIndex: async () => {
          throw new Error(
            "Transaction API error: Transaction already closed (P2028)",
          );
        },
      }),
    ).rejects.toThrow(/P2028/);

    // The queue retried it to exhaustion and dead-lettered it five minutes ago.
    // shopifySweptAt is STILL null (only the flip writes it) and no active job
    // remains, so both of the older guards are satisfied and would let a second
    // crawl through.
    db.syncJob.create.mockClear();
    clearVariantSweepCache();
    scriptQueue({
      deadLetter: deadLetteredRebuild(new Date(Date.now() - 5 * 60_000)),
    });

    // PAGE LOAD 2, through BOTH enqueue paths: the `/app` layout loader's
    // Sidekick refresh and the Catalog page's own cold-snapshot path.
    await queueSidekickShopifyIndexRebuild(SHOP);
    await getVariantSweep(SHOP);
    await flush();

    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("re-admits the crawl once the failure cooldown has elapsed, so a wedged shop still heals on its own", async () => {
    db.sidekickReadState.findUnique.mockResolvedValue(null);
    scriptQueue({
      deadLetter: deadLetteredRebuild(
        new Date(Date.now() - CATALOG_REBUILD_FAILURE_COOLDOWN_MS - 60_000),
      ),
    });

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
  });

  it("keeps the cooldown longer than the staleness TTLs that arm the re-crawl", () => {
    // A cooldown at or under the Sidekick sweep TTL would change nothing: the
    // shop would simply go stale again and re-crawl on its normal schedule.
    expect(CATALOG_REBUILD_FAILURE_COOLDOWN_MS).toBeGreaterThan(
      SHOPIFY_SWEEP_FRESH_MS,
    );
    // ...and short enough that a transient failure heals with no operator.
    expect(CATALOG_REBUILD_FAILURE_COOLDOWN_MS).toBeLessThanOrEqual(
      6 * 60 * 60 * 1_000,
    );
  });

  it("does not delay a genuine first crawl for a shop that has never run one", async () => {
    db.sidekickReadState.findUnique.mockResolvedValue(null);
    scriptQueue({});

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(db.syncJob.create).toHaveBeenCalledTimes(1);
  });

  it("holds off a shop whose ONLY rebuild was a first-ever crawl that dead-lettered", async () => {
    // The case the test above does NOT cover. "No rows at all" falls straight
    // through the cooldown; "one row, DEAD_LETTER, fresh" must not, and the two
    // shapes reach the gate by different paths. This is also the worst-looking
    // state a merchant can be in: no snapshot was ever written, so Catalog is
    // empty, and the only thing standing between them and a crawl loop on their
    // own Admin API budget is this branch.
    db.sidekickReadState.findUnique.mockResolvedValue(null);
    scriptQueue({ deadLetter: deadLetteredRebuild(new Date()) });

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(db.syncJob.create).not.toHaveBeenCalled();
  });
});

describe("making the failure cooldown diagnosable (to-do.md P2-10.5)", () => {
  // WHY LOGGING IS PART OF THE FEATURE, not decoration on it. Both enqueue call
  // sites discarded the result, so `deferredByRecentFailure` was computed and
  // thrown away and NO line anywhere said a shop was in cooldown. The visible
  // symptom of a first-ever rebuild that dead-letters is an empty Catalog page
  // that stays empty for an hour, with nothing tying it to the dead job. The
  // dead job id is the one handle that connects the two, and it is already on
  // the result.
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("names the dead job when the Sidekick refresh path is deferred", async () => {
    db.sidekickReadState.findUnique.mockResolvedValue(null);
    scriptQueue({ deadLetter: deadLetteredRebuild(new Date()) });

    await queueSidekickShopifyIndexRebuild(SHOP);

    const line = warn.mock.calls.map(([message]) => String(message)).join("\n");
    expect(line).toContain(SHOP);
    expect(line).toContain("job-dead");
    expect(line).toContain("cooldown");
  });

  it("names the dead job when the Catalog page path is deferred", async () => {
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    scriptQueue({ deadLetter: deadLetteredRebuild(new Date()) });

    await getVariantSweep(SHOP);
    await flush();

    const line = warn.mock.calls.map(([message]) => String(message)).join("\n");
    expect(line).toContain(SHOP);
    expect(line).toContain("job-dead");
  });

  it("tells a deferred placeholder apart from one that is genuinely building", async () => {
    // The banner these two feed says opposite things. "Quadru is building your
    // catalog, refresh in a moment" is TRUE for a queued rebuild and FALSE for a
    // shop the cooldown is holding off, where nothing is running and nothing
    // will for an hour. Both serve zero rows, so the flag is the only thing that
    // can tell them apart.
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);

    scriptQueue({});
    const building = await getVariantSweep(SHOP);
    expect(building.syncing).toBe(true);
    expect(building.rebuildDeferredByFailure ?? false).toBe(false);

    clearVariantSweepCache();
    scriptQueue({ deadLetter: deadLetteredRebuild(new Date()) });
    const deferred = await getVariantSweep(SHOP);
    expect(deferred.variants).toHaveLength(0);
    expect(deferred.rebuildDeferredByFailure).toBe(true);
    // NOT syncing: nothing is queued, so claiming a refresh is under way would
    // be exactly the untrue banner this flag exists to prevent.
    expect(deferred.syncing).toBe(false);
  });

  it("still refuses to publish all-zero catalog counts over Sidekick's last real ones", async () => {
    // The regression this flag could have introduced. The pre-existing guard was
    // `sweepSnapshotAt !== null || !sweepSyncing`, and a deferred placeholder
    // reports syncing: false precisely because nothing is running, so it would
    // have sailed through and overwritten Sidekick's overview with zeroes for
    // the ONE shop whose data is least trustworthy.
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    scriptQueue({ deadLetter: deadLetteredRebuild(new Date()) });

    await getComparisonContext(throwingAdmin, SHOP);
    await flush();

    expect(db.sidekickReadState.upsert).not.toHaveBeenCalled();
  });
});

function leasedJob(): LeasedSyncJob {
  return {
    id: "job-1",
    type: CATALOG_REBUILD_JOB,
    shop: SHOP,
    leaseToken: "token-1",
    attempts: 1,
  } as unknown as LeasedSyncJob;
}

function context(job: LeasedSyncJob) {
  const reportProgress = vi.fn(async () => true);
  const ctx = {
    job,
    db: prisma,
    reportProgress,
    recordLinkResults: vi.fn(async () => {}),
    alreadyRecordedLinkIds: vi.fn(async () => new Set<string>()),
    log: vi.fn(),
  } as unknown as SyncJobContext;
  return { ctx, reportProgress };
}

describe("runCatalogRebuildJob", () => {
  for (const decision of ["denied", "unverified"] as const) {
    it(`does not crawl Shopify when billing is ${decision}`, async () => {
      const sweep = vi.fn();
      const persistSnapshot = vi.fn();
      const rebuildSidekickIndex = vi.fn();
      const { ctx, reportProgress } = context(leasedJob());

      await runCatalogRebuildJob(ctx, {
        billingDecision: async () => decision,
        sweep,
        persistSnapshot,
        rebuildSidekickIndex,
      });

      expect(sweep).not.toHaveBeenCalled();
      expect(persistSnapshot).not.toHaveBeenCalled();
      expect(rebuildSidekickIndex).not.toHaveBeenCalled();
      expect(reportProgress).not.toHaveBeenCalled();
      expect(ctx.log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "catalog-rebuild-billing-paused",
          billing: decision,
        }),
      );
    });
  }

  it("crawls once, persists the snapshot, warms the cache, and rebuilds the Sidekick index", async () => {
    const crawled: VariantSweep = {
      variants: [row("A"), row("B")],
      shopCurrency: "USD",
      partial: false,
    };
    const sweep = vi.fn(async () => crawled);
    const persistSnapshot = vi.fn(async () => true);
    const storeSweep = vi.fn();
    const rebuildSidekickIndex = vi.fn(async () => noTiming);
    const at = new Date("2026-07-24T00:00:00Z");
    const { ctx, reportProgress } = context(leasedJob());

    await runCatalogRebuildJob(ctx, {
      sweep,
      persistSnapshot,
      storeSweep,
      rebuildSidekickIndex,
      now: () => at,
    });

    expect(sweep).toHaveBeenCalledExactlyOnceWith(
      SHOP,
      expect.objectContaining({ onPage: expect.any(Function) }),
    );
    // snapshotAt is stamped BEFORE the crawl and threaded through all three writes.
    expect(persistSnapshot).toHaveBeenCalledWith(
      SHOP,
      crawled,
      at,
      expect.objectContaining({ onPayloadBytes: expect.any(Function) }),
    );
    expect(storeSweep).toHaveBeenCalledWith(SHOP, crawled, at);
    expect(rebuildSidekickIndex).toHaveBeenCalledWith(
      SHOP,
      crawled,
      at,
      // The timing callback, which is how the numbers reach the failure log line
      // when the flip throws and there is no return value to read them from.
      expect.any(Function),
    );
    // Progress is reported with the final variant count.
    expect(reportProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ done: 2, total: 2 }),
    );
  });

  it("reports a partial sweep with the store's real denominator", async () => {
    // "25000 variants" on a capped crawl reads as the whole catalog. The count
    // Shopify reported for the store is what makes it honest (to-do.md P2-10.5).
    const { ctx, reportProgress } = context(leasedJob());

    await runCatalogRebuildJob(ctx, {
      sweep: async () => ({
        variants: [row("A"), row("B")],
        shopCurrency: "USD",
        partial: true,
        expectedVariants: 41320,
        expectedVariantsPrecision: "EXACT",
      }),
      persistSnapshot: async () => true,
      storeSweep: vi.fn(),
      rebuildSidekickIndex: async () => noTiming,
      now: () => new Date(),
    });

    expect(reportProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "Catalog snapshot refreshed (2 of 41320 variants).",
      }),
    );
  });

  it("says partial without a number when the count is missing or inexact", async () => {
    for (const inexact of [
      { expectedVariants: null, expectedVariantsPrecision: null },
      // A lower bound must never be presented as the store's real total.
      { expectedVariants: 10000, expectedVariantsPrecision: "AT_LEAST" },
    ]) {
      const { ctx, reportProgress } = context(leasedJob());

      await runCatalogRebuildJob(ctx, {
        sweep: async () => ({
          variants: [row("A")],
          shopCurrency: "USD",
          partial: true,
          ...inexact,
        }),
        persistSnapshot: async () => true,
        storeSweep: vi.fn(),
        rebuildSidekickIndex: async () => noTiming,
        now: () => new Date(),
      });

      expect(reportProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: "Catalog snapshot refreshed (1 variant, partial).",
        }),
      );
    }
  });

  it("does not warm the cache when a newer snapshot already won the persist guard", async () => {
    const crawled: VariantSweep = {
      variants: [row("A")],
      shopCurrency: "USD",
      partial: false,
    };
    const storeSweep = vi.fn();
    const rebuildSidekickIndex = vi.fn(async () => noTiming);

    await runCatalogRebuildJob(context(leasedJob()).ctx, {
      sweep: async () => crawled,
      persistSnapshot: async () => false, // lost the monotonic guard
      storeSweep,
      rebuildSidekickIndex,
      now: () => new Date(),
    });

    expect(storeSweep).not.toHaveBeenCalled();
    expect(rebuildSidekickIndex).toHaveBeenCalledTimes(1);
  });

  it("stamps the drain loop's heartbeat on every crawl page", async () => {
    // A 100-page crawl runs 20-30 minutes. The sync-job drain marks itself
    // in flight for the whole pass, and WORKER_MAX_IN_FLIGHT_MS is 15 minutes,
    // so without a per-page stamp a SUCCEEDING crawl reports the worker stale,
    // fails the /readyz worker check, and can fail a deploy (to-do.md P2-10.5).
    const at = new Date("2026-07-24T00:00:00Z");
    const marks: Array<[string, number]> = [];

    await runCatalogRebuildJob(context(leasedJob()).ctx, {
      sweep: async (_shop, options) => {
        options?.onPage?.({
          pageIndex: 0,
          variants: 250,
          expectedVariants: 41320,
          expectedVariantsPrecision: "EXACT",
        });
        options?.onPage?.({
          pageIndex: 1,
          variants: 500,
          expectedVariants: 41320,
          expectedVariantsPrecision: "EXACT",
        });
        return { variants: [row("A")], shopCurrency: "USD", partial: true };
      },
      persistSnapshot: async () => true,
      storeSweep: vi.fn(),
      rebuildSidekickIndex: async () => noTiming,
      now: () => at,
      markLoopProgress: (loop, nowMs) => marks.push([loop, nowMs]),
    });

    expect(marks).toEqual([
      ["sync-job-drain", at.getTime()],
      ["sync-job-drain", at.getTime()],
    ]);
  });

  it("logs the store's measured size while the crawl is still running", async () => {
    // The measurement is captured on page 0 but was only reported once the
    // whole crawl succeeded, losing it on exactly the oversized stores it
    // exists to size, which are the ones most likely to fail or be truncated.
    const { ctx } = context(leasedJob());
    const log = vi.mocked(ctx.log);
    let measuredDuringCrawl = false;

    await runCatalogRebuildJob(ctx, {
      sweep: async (_shop, options) => {
        options?.onPage?.({
          pageIndex: 0,
          variants: 250,
          expectedVariants: 41320,
          expectedVariantsPrecision: "EXACT",
        });
        measuredDuringCrawl = log.mock.calls.some(
          ([record]) =>
            (record as { event?: string }).event === "catalog-rebuild-measured",
        );
        options?.onPage?.({
          pageIndex: 1,
          variants: 500,
          expectedVariants: 41320,
          expectedVariantsPrecision: "EXACT",
        });
        return { variants: [row("A")], shopCurrency: "USD", partial: true };
      },
      persistSnapshot: async () => true,
      storeSweep: vi.fn(),
      rebuildSidekickIndex: async () => noTiming,
      now: () => new Date(),
    });

    expect(measuredDuringCrawl).toBe(true);
    const measured = log.mock.calls.filter(
      ([record]) =>
        (record as { event?: string }).event === "catalog-rebuild-measured",
    );
    // The count cannot change mid-crawl, so page 1 must not re-log it.
    expect(measured).toHaveLength(1);
    expect(measured[0][0]).toMatchObject({
      shop: SHOP,
      expectedVariants: 41320,
      expectedVariantsPrecision: "EXACT",
    });
  });

  it("logs the four numbers that decide the crawl ceiling", async () => {
    // productVariantsCount measures DEMAND. These measure CAPACITY, which is
    // still an estimate in app/lib/catalog-limits.ts and only stops being one
    // if the real values reach the logs (to-do.md P2-10.5).
    const { ctx } = context(leasedJob());
    const log = vi.mocked(ctx.log);
    let tick = 0;
    const rssSamples = [100, 900, 400, 700];

    await runCatalogRebuildJob(ctx, {
      sweep: async () => ({
        variants: [row("A")],
        shopCurrency: "USD",
        partial: false,
      }),
      persistSnapshot: async (_shop, _sweep, _at, options) => {
        options?.onPayloadBytes?.(12_345);
        return true;
      },
      storeSweep: vi.fn(),
      rebuildSidekickIndex: async () => ({ stageMs: 21, flipMs: 34 }),
      now: () => new Date(),
      monotonicMs: () => (tick += 10),
      rssBytes: () => rssSamples.shift() ?? 0,
    });

    const completed = log.mock.calls.find(
      ([record]) =>
        (record as { event?: string }).event === "catalog-rebuild-completed",
    );
    expect(completed?.[0]).toMatchObject({
      // Overrides the sync-job sink's own `sync-job-worker` tag: without it the
      // capacity telemetry is indistinguishable from queue plumbing, and the
      // ceiling-decision runbook's query stops being a one-field match.
      type: "catalog-rebuild",
      crawlMs: 10,
      snapshotBytes: 12_345,
      // The max across the samples, not the last one.
      peakRssBytes: 900,
      stageMs: 21,
      flipMs: 34,
    });
  });

  it("reports what the sweep cache is retaining on the same line as the peak it feeds", async () => {
    // peakRssBytes on its own cannot separate "this one rebuild was expensive"
    // from "N shops' sweeps are permanently resident", and those two argue for
    // opposite next moves on SWEEP_MAX_PAGES. Reading them off one line is the
    // point, so they are logged together rather than left to be correlated by
    // timestamp across two events.
    const { ctx } = context(leasedJob());
    const log = vi.mocked(ctx.log);

    // Sampled AFTER storeSweep, so the sweep this rebuild just published counts.
    const storeSweep = vi.fn();
    await runCatalogRebuildJob(ctx, {
      sweep: async () => ({
        variants: [row("A")],
        shopCurrency: "USD",
        partial: false,
      }),
      persistSnapshot: async () => true,
      storeSweep,
      rebuildSidekickIndex: async () => noTiming,
      now: () => new Date(),
      cacheRetention: () => ({ shops: 3, variants: 12_500 }),
    });

    const completed = log.mock.calls.find(
      ([record]) =>
        (record as { event?: string }).event === "catalog-rebuild-completed",
    );
    expect(completed?.[0]).toMatchObject({
      cachedShops: 3,
      cachedVariants: 12_500,
    });
  });

  it("reads the real sweep cache by default, not a number the job made up", async () => {
    // The injected retention above proves the field is logged; this proves the
    // default is wired to the map that actually holds the memory. A field that
    // reported a constant would be worse than none, since the next ceiling
    // revision is meant to be set from it.
    clearVariantSweepCache();
    const { ctx } = context(leasedJob());
    const log = vi.mocked(ctx.log);

    await runCatalogRebuildJob(ctx, {
      sweep: async () => ({
        variants: [row("A"), row("B"), row("C")],
        shopCurrency: "USD",
        partial: false,
      }),
      persistSnapshot: async () => true,
      // The REAL storeFreshSweep, so the cache genuinely holds this sweep.
      storeSweep: storeFreshSweep,
      rebuildSidekickIndex: async () => noTiming,
      now: () => new Date(),
    });

    const completed = log.mock.calls.find(
      ([record]) =>
        (record as { event?: string }).event === "catalog-rebuild-completed",
    );
    expect(completed?.[0]).toMatchObject({ cachedShops: 1, cachedVariants: 3 });
  });

  // -------------------------------------------------------------------
  // A SHOP CAN UNINSTALL WHILE THE CRAWL IS RUNNING.
  //
  // The crawl is minutes long and app/uninstalled's teardown cannot cancel a
  // handler already in flight, so the rebuild has to re-check before it writes.
  // The index flip already guards itself this way (replaceSidekickShopifyIndex
  // opens its transaction with the same Session probe); the durable snapshot and
  // the in-memory sweep cache did not, so a mid-crawl uninstall left a fresh
  // ShopifyCatalogSnapshot row and a warm cache for a torn-down shop.
  describe("a shop that uninstalled mid-crawl", () => {
    it("abandons the rebuild without persisting anything", async () => {
      const persistSnapshot = vi.fn(async () => true);
      const storeSweep = vi.fn();
      const rebuildSidekickIndex = vi.fn(async () => noTiming);
      const { ctx } = context(leasedJob());
      const log = vi.mocked(ctx.log);

      await runCatalogRebuildJob(ctx, {
        sweep: async () => ({
          variants: [row("A")],
          shopCurrency: "USD",
          partial: false,
        }),
        persistSnapshot,
        storeSweep,
        rebuildSidekickIndex,
        isShopInstalled: async () => false,
        now: () => new Date(),
      });

      // All three writes, not just the two that were unguarded: one predicate.
      expect(persistSnapshot).not.toHaveBeenCalled();
      expect(storeSweep).not.toHaveBeenCalled();
      expect(rebuildSidekickIndex).not.toHaveBeenCalled();

      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "catalog-rebuild-abandoned-uninstalled",
          shop: SHOP,
          jobId: "job-1",
          variants: 1,
        }),
      );
      // An uninstall is NOT a retryable failure: the job returns cleanly (no
      // throw above), so it must not also look like one to the queue's
      // dead-letter path or to the cooldown that would park a reinstall.
      expect(log).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "catalog-rebuild-failed" }),
      );
    });

    it("reads the real Session row by default, so no injected probe is needed", async () => {
      // The injected probe above proves the gate exists; this proves its default
      // is wired to the same row the Sidekick flip guard reads, rather than to a
      // constant that would let the snapshot through in production.
      db.session.findFirst.mockResolvedValue(null);
      const persistSnapshot = vi.fn(async () => true);
      const storeSweep = vi.fn();
      const rebuildSidekickIndex = vi.fn(async () => noTiming);

      await runCatalogRebuildJob(context(leasedJob()).ctx, {
        sweep: async () => ({
          variants: [row("A")],
          shopCurrency: "USD",
          partial: false,
        }),
        persistSnapshot,
        storeSweep,
        rebuildSidekickIndex,
        now: () => new Date(),
      });

      expect(db.session.findFirst).toHaveBeenCalledWith({
        where: { shop: SHOP },
        select: { id: true },
      });
      expect(persistSnapshot).not.toHaveBeenCalled();
      expect(storeSweep).not.toHaveBeenCalled();
      expect(rebuildSidekickIndex).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------
  // THE MEASUREMENTS HAVE TO SURVIVE A FAILURE (to-do.md P2-10.5).
  //
  // This branch already fixed this exact shape once, moving expectedVariants
  // onto the page-0 callback, on the argument that the stores a measurement
  // exists to size are the ones whose crawl is most likely to fail. The same
  // argument applies to the capacity block and was not carried through: crawlMs,
  // snapshotBytes, peakRssBytes and flipMs were arguments to the
  // catalog-rebuild-completed line only.
  //
  // So the documented purpose of flipMs, "does the flip fit
  // SIDEKICK_FLIP_TIMEOUT_MS, whose overrun is a perpetual crawl loop rather than
  // one failure", was unobservable in exactly the overrun case: the flip blows
  // its budget, P2028 propagates, the job retries and dead-letters, the cooldown
  // parks the shop for an hour, and nothing is logged.
  describe("a failed rebuild still reports what it measured", () => {
    it("logs the numbers it reached and the phase that failed when the flip throws", async () => {
      const { ctx } = context(leasedJob());
      const log = vi.mocked(ctx.log);
      let tick = 0;
      const boom = new Error(
        "Transaction API error: Transaction already closed",
      );

      await expect(
        runCatalogRebuildJob(ctx, {
          sweep: async () => ({
            variants: [row("A"), row("B")],
            shopCurrency: "USD",
            partial: false,
          }),
          persistSnapshot: async (_shop, _sweep, _at, options) => {
            options?.onPayloadBytes?.(98_765);
            return true;
          },
          storeSweep: vi.fn(),
          // The real function reports through this callback from its own finally
          // and THEN throws, which is what the failure line reads.
          rebuildSidekickIndex: async (_shop, _sweep, _at, onTiming) => {
            onTiming?.({ stageMs: 900, flipMs: 25_000 });
            throw boom;
          },
          now: () => new Date(),
          monotonicMs: () => (tick += 10),
          rssBytes: () => 4_242,
          cacheRetention: () => ({ shops: 2, variants: 30 }),
          // MUST STILL THROW: the durable queue's retry, backoff, dead-letter and
          // cooldown behaviour is driven entirely by this, and logging must not
          // turn a failure into a success.
        }),
      ).rejects.toThrow(boom);

      const failed = log.mock.calls.find(
        ([record]) =>
          (record as { event?: string }).event === "catalog-rebuild-failed",
      );
      expect(failed?.[0]).toMatchObject({
        type: "catalog-rebuild",
        // A rebuild that threw says so rather than inheriting the sink's info
        // default — L11 in docs/monitoring.md counts these per shop per hour.
        level: "error",
        failedPhase: "flip",
        error: "Transaction API error: Transaction already closed",
        // Everything the run got as far as measuring, including the flip that
        // blew its budget. flipMs: 25000 is the whole point: zero, which is what
        // this used to report, is the most reassuring value the field can take.
        crawlMs: 10,
        persistMs: 10,
        stageMs: 900,
        flipMs: 25_000,
        snapshotBytes: 98_765,
        peakRssBytes: 4_242,
        variants: 2,
        cachedShops: 2,
        cachedVariants: 30,
      });
      // And no success line, so a log query cannot count this as a rebuild that
      // completed.
      expect(
        log.mock.calls.some(
          ([record]) =>
            (record as { event?: string }).event ===
            "catalog-rebuild-completed",
        ),
      ).toBe(false);
    });

    it("names the crawl as the failed phase and reports nulls for what it never reached", async () => {
      // The other end of the same line. A crawl that dies has no snapshot bytes
      // and no flip to time, and the fields have to say "not reached" rather than
      // zero: a zero here reads as a measurement of a fast step.
      const { ctx } = context(leasedJob());
      const log = vi.mocked(ctx.log);

      await expect(
        runCatalogRebuildJob(ctx, {
          sweep: async () => {
            throw new Error("Throttled");
          },
          persistSnapshot: async () => true,
          storeSweep: vi.fn(),
          rebuildSidekickIndex: async () => noTiming,
          now: () => new Date(),
        }),
      ).rejects.toThrow("Throttled");

      const failed = log.mock.calls.find(
        ([record]) =>
          (record as { event?: string }).event === "catalog-rebuild-failed",
      );
      expect(failed?.[0]).toMatchObject({
        failedPhase: "crawl",
        crawlMs: null,
        persistMs: null,
        stageMs: null,
        flipMs: null,
        snapshotBytes: null,
        variants: null,
      });
    });

    it("names the persist as the failed phase and keeps the crawl it already measured", async () => {
      const { ctx } = context(leasedJob());
      const log = vi.mocked(ctx.log);
      let tick = 0;

      await expect(
        runCatalogRebuildJob(ctx, {
          sweep: async () => ({
            variants: [row("A")],
            shopCurrency: "USD",
            partial: false,
          }),
          persistSnapshot: async (_shop, _sweep, _at, options) => {
            options?.onPayloadBytes?.(1_048_576);
            throw new Error("value too long for type character varying");
          },
          storeSweep: vi.fn(),
          rebuildSidekickIndex: async () => noTiming,
          now: () => new Date(),
          monotonicMs: () => (tick += 10),
        }),
      ).rejects.toThrow("value too long");

      const failed = log.mock.calls.find(
        ([record]) =>
          (record as { event?: string }).event === "catalog-rebuild-failed",
      );
      // snapshotBytes survives even though the persist THREW, which is the
      // measurement that matters most here: the single-jsonb ceiling is the
      // binding constraint, and a persist that fails on size is the run that
      // proves where it is.
      expect(failed?.[0]).toMatchObject({
        failedPhase: "persist",
        crawlMs: 10,
        persistMs: null,
        snapshotBytes: 1_048_576,
        variants: 1,
      });
    });
  });
});
