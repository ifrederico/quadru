import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// DELIBERATELY NOT MOCKING ../app/db.server. Every other suite replaces it with
// a Prisma mock, which is exactly why the client's own construction had no
// coverage at all: the one thing under test here is what the REAL PrismaClient
// was built with.
import prisma, {
  DATABASE_LOCK_TIMEOUT_MS,
  DATABASE_STATEMENT_TIMEOUT_MS,
  PRISMA_DEFAULT_TRANSACTION_OPTIONS,
} from "../app/db.server";
import {
  SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS,
  SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
  SIDEKICK_FLIP_MAX_WAIT_MS,
  SIDEKICK_FLIP_TIMEOUT_MS,
  SIDEKICK_INLINE_WRITE_MAX_WAIT_MS,
  SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
  SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
  SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
  clearSidekickSquareIndex,
  deleteSidekickShopifyProducts,
  markSidekickShopifyIndexIncomplete,
  patchSidekickShopifyProduct,
  persistSidekickCatalogCounts,
} from "../app/.server/sidekick-read-model";
import { CATALOG_REBUILD_JOB } from "../app/.server/catalog-rebuild";
import {
  SYNC_JOB_ADMISSION_MAX_WAIT_MS,
  SYNC_JOB_ADMISSION_TIMEOUT_MS,
  enqueueExclusiveSyncJob,
} from "../app/.server/sync-jobs";
import { SHOP_LIFECYCLE_TRANSACTION_OPTIONS } from "../app/.server/shop-lifecycle-lock";
import { recordShopInstallation, teardownShop } from "../app/.server/teardown.server";

// Prisma's own defaults, restated here so the constants in app/db.server.ts are
// checked against the values they claim to pin rather than against themselves.
const PRISMA_DEFAULT_TIMEOUT_MS = 5_000;
const PRISMA_DEFAULT_MAX_WAIT_MS = 2_000;

/** Intercept the REAL client's $transaction and record, per call, BOTH the
 *  budget the call site asked for and the advisory-lock key it takes.
 *
 *  The key half is why the callback is invoked at all. Asserting a budget alone
 *  cannot tell "the right number on the wrong lock" from "the right number on
 *  the right lock", and the retired advisory-lock-budgets item in to-do.md is a
 *  claim about lock keys: every BLOCKING
 *  pg_advisory_xact_lock must sit under lock_timeout. So the stub `tx` captures
 *  the interpolated key from the first $queryRaw and throws a private sentinel,
 *  which this harness swallows — every call site under test takes its lock as
 *  its first statement, including the pg_try_advisory_xact_lock inline probe,
 *  so nothing after it needs to run and no database is touched. */
function recordLockBudgets(): {
  keyOf: (callIndex: number) => string | null;
  optionsOf: (callIndex: number) => unknown;
  callCount: () => number;
} {
  const seen: Array<{ key: string | null; options: unknown }> = [];
  vi.spyOn(prisma, "$transaction").mockImplementation((async (
    work: unknown,
    options: unknown,
  ) => {
    let key: string | null = null;
    const stop = Symbol("stop-after-lock");
    const tx = {
      $queryRaw: (_sql: TemplateStringsArray, ...values: unknown[]) => {
        key = typeof values[0] === "string" ? values[0] : null;
        throw stop;
      },
    };
    try {
      await (work as (t: unknown) => Promise<unknown>)(tx);
    } catch (error) {
      if (error !== stop) throw error;
    }
    seen.push({ key, options });
    return undefined;
  }) as unknown as typeof prisma.$transaction);
  return {
    keyOf: (callIndex: number) => seen[callIndex]?.key ?? null,
    optionsOf: (callIndex: number) => seen[callIndex]?.options,
    callCount: () => seen.length,
  };
}

const SWEEP_ROW = {
  variantId: "gid://shopify/ProductVariant/1",
  variantTitle: null,
  sku: "BUDGET-001",
  priceCents: 100,
  inventoryQuantity: 0,
  productId: "gid://shopify/Product/1",
  productTitle: "Budget",
  productStatus: "ACTIVE",
  productType: null,
  productTotalInventory: 0,
  productCreatedAtMs: null,
  productUpdatedAtMs: null,
  variantImageUrl: null,
  productImageUrl: null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the process-wide interactive-transaction budget", () => {
  it("keeps the CLIENT default short, so a new call site cannot silently hold a connection for a minute", () => {
    // THE INVERSION (to-do.md P2-10.5), and the property that has to survive
    // every future edit to this file.
    //
    // This client briefly carried timeout 55,000 / maxWait 10,000, so that every
    // optionless prisma.$transaction in the app could sit out an index flip.
    // A transaction's timeout is not only how long it may take to fail, it is
    // how long it may HOLD A POOLED CONNECTION, and DATABASE_URL carries no pool
    // parameters, so the pool is num_physical_cpus * 2 + 1, about FIVE on the
    // 2-vCPU single-process box (to-do.md V9.6), shared by the embedded app, the
    // webhook inbox drain and inventory sync.
    //
    // The raise then had to be undone call site by call site, and the undoing was
    // already incomplete: persistSidekickCatalogCounts (fired void on EVERY
    // Catalog load) and enqueueExclusiveSyncJob (fired void on EVERY embedded
    // page load) both take a BLOCKING per-shop advisory lock, so a merchant
    // switching tabs serialized them against themselves and the loser held one of
    // five connections for up to 55 seconds with nothing awaiting it.
    //
    // Short by default, long only where a call site asks and says why. The
    // consequence asserted here is the one that matters: an optionless caller
    // CANNOT sit out a flip, so a lock-waiting transaction that needs to must
    // declare itself and cannot inherit the ability by accident.
    expect(PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout).toBeLessThan(
      SIDEKICK_FLIP_TIMEOUT_MS,
    );
    expect(PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout).toBeLessThan(
      SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
    );
    // Pinned to Prisma's own defaults rather than inherited from them, so a
    // Prisma upgrade that changes its defaults cannot move every budget in the
    // app at once.
    expect(PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout).toBe(
      PRISMA_DEFAULT_TIMEOUT_MS,
    );
    expect(PRISMA_DEFAULT_TRANSACTION_OPTIONS.maxWait).toBe(
      PRISMA_DEFAULT_MAX_WAIT_MS,
    );
  });

  it("sizes the waiter's budget from lock_timeout plus its own work, because that is the wait that can actually happen", () => {
    // THE DERIVATION, AND THE ONE IT REPLACES (to-do.md retired item:
    // advisory-lock budgets). The worker budget
    // briefly sat at 15s, derived as "half of lock_timeout" on the belief that
    // no wait-sized budget could exist — the reasoning being that a full-length
    // flip (25s) plus the waiter's own statements (5s) already reaches 30s.
    //
    // That conflated two different bounds. lock_timeout bounds how long ONE
    // STATEMENT may wait for a lock; it does not bound the holder. A waiter
    // behind a 25s flip is granted the lock at 25s, comfortably under 30s, and
    // proceeds — so a wait-sized budget was always possible. At 15s every write
    // that waited out a 15-30s flip instead died with P2028, and died AFTER the
    // full wait (Postgres cannot interrupt a waiter already queued in its lock
    // manager), burning an inbox attempt and freeing no connection at all.
    //
    // So the budget is WAIT-SIZED, and the derivation is exact rather than a
    // judgement call: the longest wait Postgres will grant, plus the same
    // critical section the inline path budgets for.
    expect(SIDEKICK_WORKER_WRITE_TIMEOUT_MS).toBe(
      DATABASE_LOCK_TIMEOUT_MS + SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
    );
    // Still under statement_timeout, so a single wedged statement is killed by
    // Postgres (57014) rather than racing the aggregate budget.
    expect(SIDEKICK_WORKER_WRITE_TIMEOUT_MS).toBeLessThan(
      DATABASE_STATEMENT_TIMEOUT_MS,
    );
    // Above the inline budget: a worker write still WAITS for the lock, so it
    // needs strictly more room than the path that declines instantly.
    expect(SIDEKICK_WORKER_WRITE_TIMEOUT_MS).toBeGreaterThan(
      SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
    );
    // maxWait is time spent waiting FOR a connection, before the transaction
    // opens, so it costs no connection residency and can afford to be generous
    // on the paths that have already spent a crawl getting here. Kept at or
    // above the flip's so nobody "tidies" it down to two thirds of the timeout.
    expect(SIDEKICK_WORKER_WRITE_MAX_WAIT_MS).toBeGreaterThanOrEqual(
      SIDEKICK_FLIP_MAX_WAIT_MS,
    );
  });

  it("keeps the flip under the lock_timeout that actually cancels its waiters", () => {
    // THE BOUND THE PREVIOUS DERIVATION MISSED. V9.5 put THREE settings on the
    // production DATABASE_URL: statement_timeout = 60s,
    // idle_in_transaction_session_timeout = 30s, and lock_timeout = 30s. Only
    // the first two were enumerated, and lock_timeout is the one that governs a
    // lock waiter: lockSidekickSource takes pg_advisory_xact_lock, which goes
    // through Postgres' ordinary lock manager.
    //
    // At the old 45s flip the numbers looked mutually consistent and were not.
    // A flip holding sidekick:SHOPIFY:<shop> for 40s succeeds inside its own
    // budget; patchSidekickShopifyProduct arriving a second later blocks and is
    // cancelled by Postgres at 30s with 55P03, never reaching the Prisma budget
    // at all. The waiter died either way, only with a different SQLSTATE.
    //
    // THIS ASSERTION EXISTS BECAUSE NO INTEGRATION TEST CAN CATCH IT. The
    // throwaway DATABASE_URL the PostgreSQL suite runs against carries none of
    // the V9.5 options, so a test that holds the lock for a few seconds passes
    // whether or not the flip fits under 30s in production. The only place the
    // relationship is checkable is here, against the declared constant.
    expect(SIDEKICK_FLIP_TIMEOUT_MS).toBeLessThan(DATABASE_LOCK_TIMEOUT_MS);
    // Margin, not a hair under: a waiter is not granted the lock the instant the
    // holder's transaction ends, and the flip's own budget is a ceiling it is
    // allowed to reach.
    expect(
      DATABASE_LOCK_TIMEOUT_MS - SIDEKICK_FLIP_TIMEOUT_MS,
    ).toBeGreaterThanOrEqual(5_000);
  });

  it("gives the inline webhook patch a budget short enough not to pin the pool", () => {
    // WHY THE INLINE PATH IS NOT ON THE WORKER BUDGET. applyProductUpdateWebhook
    // is awaited before the 200 in webhooks.products.update.ts. It does not wait
    // for the writer lock at all (pg_try_advisory_xact_lock), so this budget
    // bounds only its own statements — but if it ever DID block, a long budget
    // would have it HOLD a pooled connection for the whole wait. A handful of
    // concurrent deliveries for one shop during one flip can pin the rest of a
    // five-connection pool, and then every other transaction in the process
    // fails its own maxWait: page loads, the /readyz check, the inbox drain.
    expect(SIDEKICK_INLINE_WRITE_TIMEOUT_MS).toBeLessThan(
      SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
    );
    expect(SIDEKICK_INLINE_WRITE_MAX_WAIT_MS).toBeLessThan(
      SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
    );
    // Shopify times a webhook delivery out at 5s and redelivers, so an inline
    // patch still holding a connection past that is working for a response
    // nobody is reading.
    expect(SIDEKICK_INLINE_WRITE_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    // And it must NOT be long enough to sit out a full flip: that is the whole
    // distinction between this budget and the worker's.
    expect(SIDEKICK_INLINE_WRITE_TIMEOUT_MS).toBeLessThan(
      SIDEKICK_FLIP_TIMEOUT_MS,
    );
  });

  it("stays under the statement_timeout, so the aggregate bound is the app's own", () => {
    // Below the 60s statement_timeout on the production DATABASE_URL (to-do.md
    // V9.5): the aggregate budget then trips as a catchable P2028 while a SINGLE
    // wedged statement is still killed by Postgres as 57014. Two separately
    // diagnosable failures rather than a race between them.
    expect(SIDEKICK_WORKER_WRITE_TIMEOUT_MS).toBeLessThan(
      DATABASE_STATEMENT_TIMEOUT_MS,
    );
  });

  it("orders every bound with the client default at the bottom, the lock holders under lock_timeout and the waiter above it", () => {
    // The numbers stated once, in one place, in the order they have to be in.
    // Each pairwise relationship above is checked with its own reasoning; this
    // asserts they compose, which is the property that was violated when the flip
    // sat at 45s: every individual comparison in the file passed while the flip
    // still outlasted the lock_timeout nobody had written down.
    //
    // The CLIENT DEFAULT is the smallest of all, which is the inversion
    // expressed as an ordering: everything longer than it is something a call
    // site had to ask for.
    //
    // THE WAITER SITS ABOVE lock_timeout AND THAT IS CORRECT, which is the one
    // line of this file most likely to be "fixed" back into a regression. A
    // waiter's lock wait is bounded PER STATEMENT by lock_timeout — Postgres
    // cancels it at 30s with 55P03 — so its transaction budget has to cover
    // that wait PLUS the work that follows the grant, or it dies of its own
    // budget at the moment it finally gets the lock. HOLDER budgets are the
    // opposite: they bound work while somebody else may be queued behind them,
    // so every one of them stays under lock_timeout.
    const bounds = [
      PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout,
      SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
      SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
      SYNC_JOB_ADMISSION_TIMEOUT_MS,
      SHOP_LIFECYCLE_TRANSACTION_OPTIONS.timeout,
      SIDEKICK_FLIP_TIMEOUT_MS,
      DATABASE_LOCK_TIMEOUT_MS,
      SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
      DATABASE_STATEMENT_TIMEOUT_MS,
    ];
    expect(bounds).toEqual([...bounds].sort((a, b) => a - b));
    expect(Math.min(...bounds)).toBe(PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout);

    // THE ADVISORY-LOCK BUDGET REQUIREMENT ITSELF, stated as a table rather
    // than as prose so a new
    // advisory lock cannot be added without a row here. Every entry either HOLDS
    // a pg_advisory_xact_lock or waits for one, and the two roles are bounded in
    // opposite directions against the same lock_timeout.
    const advisoryLockBudgets = [
      { key: "sidekick:<SOURCE> flip", role: "holder", ms: SIDEKICK_FLIP_TIMEOUT_MS },
      { key: "sidekick:<SOURCE> worker", role: "waiter", ms: SIDEKICK_WORKER_WRITE_TIMEOUT_MS },
      // The inline path never waits (pg_try_advisory_xact_lock), so its budget
      // covers only the work it does once it HAS the lock.
      { key: "sidekick:<SOURCE> inline try", role: "holder", ms: SIDEKICK_INLINE_WRITE_TIMEOUT_MS },
      { key: "sidekick:COUNTS", role: "holder", ms: SIDEKICK_COUNTS_WRITE_TIMEOUT_MS },
      { key: "sync-job-admission", role: "holder", ms: SYNC_JOB_ADMISSION_TIMEOUT_MS },
      { key: "shop-lifecycle", role: "holder", ms: SHOP_LIFECYCLE_TRANSACTION_OPTIONS.timeout },
    ] as const;
    for (const { key, role, ms } of advisoryLockBudgets) {
      if (role === "holder") {
        expect(
          ms,
          `${key} HOLDS the lock, so it must fit under lock_timeout or it tears ` +
            "its own waiters down with 55P03",
        ).toBeLessThan(DATABASE_LOCK_TIMEOUT_MS);
      } else {
        expect(
          ms,
          `${key} WAITS for the lock, so its budget must cover a full ` +
            "lock_timeout wait plus its own statements, or it expires at the " +
            "moment the lock is granted",
        ).toBeGreaterThan(DATABASE_LOCK_TIMEOUT_MS);
      }
    }
  });

  it("is actually wired into the client, not merely exported next to it", () => {
    // Asserting the exported constants alone would pass on a client that was
    // still constructed bare, which is precisely the state this change fixed.
    // Prisma exposes no public getter for its resolved options, so this reads an
    // INTERNAL (_engineConfig.transactionOptions). That is a deliberate,
    // documented coupling: if a Prisma upgrade moves it, this test fails loudly
    // and the next person re-checks the wiring by hand, which is a far better
    // outcome than silently losing the only coverage the constructor has.
    const engineConfig = (
      prisma as unknown as {
        _engineConfig?: {
          transactionOptions?: { timeout?: number; maxWait?: number };
        };
      }
    )._engineConfig;
    expect(
      engineConfig?.transactionOptions,
      "Prisma no longer exposes resolved transactionOptions at " +
        "_engineConfig.transactionOptions; re-verify app/db.server.ts wiring",
    ).toBeDefined();
    expect(engineConfig?.transactionOptions).toEqual({
      timeout: PRISMA_DEFAULT_TRANSACTION_OPTIONS.timeout,
      maxWait: PRISMA_DEFAULT_TRANSACTION_OPTIONS.maxWait,
    });
  });
});

// -----------------------------------------------------------------------
// WHICH LOCK EACH CALL SITE TAKES, AND ON WHAT BUDGET
// (to-do.md retired item: advisory-lock budgets)
//
// The constants above only describe a hierarchy. These tests assert, per
// writer, the PAIR (advisory-lock key, transaction options) — because the
// previous round got the pairing wrong twice in opposite directions: the global
// raise put EVERY optionless transaction on 55s and the opt-down list was
// assembled by hand, and then two per-page-load writers on BLOCKING locks were
// left inheriting the default with nothing naming a budget for them at all.
//
// WHAT REPLAYS A CANCELLED WAIT ON EACH WORKER-BUDGET PATH. Every "worker"
// caller must have an answer, because a wait that outruns the production
// lock_timeout is cancelled by Postgres (55P03) rather than granted:
//
//   patchSidekickShopifyProduct      ← applyProductUpdateWebhook ← WebhookInbox
//   deleteSidekickShopifyProducts    ← applyProductDeleteWebhook ← WebhookInbox
//   markSidekickShopifyIndexIncomplete ← both unmappable-payload branches, same
//     → runWebhookInboxWorkerOnce → failQueueRow → RETRYABLE with equal-jitter
//       backoff (1s base, 60s cap), up to five attempts, then DEAD_LETTER. A 25s
//       flip is over well inside attempts 2-3. Proven end to end in
//       tests/webhook-inbox-worker.test.ts (the 55P03 and P2028 classification)
//       and tests/sidekick-read-model.postgres.test.ts (the cancellation itself,
//       against a database carrying a real lock_timeout).
//
//   Catalog missing-product eviction ← app.catalog.tsx loader
//     → NOTHING replays it, which is why it passes "inline" instead: it tries
//       the lock, declines in milliseconds, logs, and waits for the next sweep
//       or the next page load. Covered in tests/catalog-missing-product-eviction.test.ts.
//
//   clearSidekickSquareIndex ← no production caller
//     → no replay exists, so the absence of callers is enforced structurally
//       below rather than trusted to a comment.
describe("who runs on which budget", () => {
  const SHOP = "budget-audit.myshopify.com";

  it("gives persistSidekickCatalogCounts its own named short budget on sidekick:COUNTS", async () => {
    // FIRED DETACHED (void) FROM getComparisonContext ON EVERY CATALOG PAGE
    // LOAD, and from every detached getComparisonContext the Sidekick
    // catalog_overview repair path starts. It locks sidekick:COUNTS:<shop> with a
    // BLOCKING pg_advisory_xact_lock, so a merchant switching tabs serializes
    // these against themselves. Nothing awaits the result, which is exactly what
    // made a long hold invisible: no request stalled here, and the damage landed
    // on whoever could not get one of about five pooled connections.
    const recorded = recordLockBudgets();

    await persistSidekickCatalogCounts(SHOP, { all: 1 });

    expect(recorded.callCount()).toBe(1);
    expect(recorded.keyOf(0)).toBe(`sidekick:COUNTS:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual({
      timeout: SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS,
    });
  });

  it("gives enqueueExclusiveSyncJob its own named short budget on sync-job-admission", async () => {
    // FIRED DETACHED (void) FROM queueSidekickShopifyIndexRebuild ON EVERY
    // EMBEDDED PAGE LOAD, and on every Sidekick lookup_sku /
    // get_sku_recommendation miss. It locks
    // sync-job-admission:CATALOG_REBUILD:<shop>, blocking and per shop, for a
    // critical section of one lock plus two indexed findFirsts plus one insert.
    const recorded = recordLockBudgets();

    await enqueueExclusiveSyncJob({
      type: CATALOG_REBUILD_JOB,
      shop: SHOP,
      idempotencyKey: "budget-audit",
    });

    expect(recorded.callCount()).toBe(1);
    expect(recorded.keyOf(0)).toBe(
      `sync-job-admission:${CATALOG_REBUILD_JOB}:${SHOP}`,
    );
    expect(recorded.optionsOf(0)).toEqual({
      timeout: SYNC_JOB_ADMISSION_TIMEOUT_MS,
      maxWait: SYNC_JOB_ADMISSION_MAX_WAIT_MS,
    });
  });

  const workerBudget = {
    timeout: SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
    maxWait: SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
  };
  const inlineBudget = {
    timeout: SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
    maxWait: SIDEKICK_INLINE_WRITE_MAX_WAIT_MS,
  };

  // The three Shopify writers of sidekick:SHOPIFY:<shop>. All three default to
  // "worker" so a new call site inherits the budget with a replay behind it,
  // and all three are reachable on "inline" from the webhook routes. Both
  // directions are pinned, because the same mistake is possible either way: a
  // route path silently promoted to "worker" pins a pooled connection, and a
  // worker path demoted to "inline" silently drops a delivery the inbox
  // believes was applied.
  it("puts patchSidekickShopifyProduct on sidekick:SHOPIFY, worker by default and inline on request", async () => {
    const recorded = recordLockBudgets();

    await patchSidekickShopifyProduct(SHOP, [SWEEP_ROW]);
    await patchSidekickShopifyProduct(SHOP, [SWEEP_ROW], new Date(), "inline");

    expect(recorded.callCount()).toBe(2);
    expect(recorded.keyOf(0)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(workerBudget);
    expect(recorded.keyOf(1)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(1)).toEqual(inlineBudget);
  });

  it("puts deleteSidekickShopifyProducts on sidekick:SHOPIFY, worker by default and inline on request", async () => {
    const recorded = recordLockBudgets();

    await deleteSidekickShopifyProducts(SHOP, ["gid://shopify/Product/1"]);
    await deleteSidekickShopifyProducts(
      SHOP,
      ["gid://shopify/Product/1"],
      new Date(),
      "inline",
    );

    expect(recorded.callCount()).toBe(2);
    expect(recorded.keyOf(0)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(workerBudget);
    expect(recorded.keyOf(1)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(1)).toEqual(inlineBudget);
  });

  it("puts markSidekickShopifyIndexIncomplete on sidekick:SHOPIFY, worker by default and inline on request", async () => {
    const recorded = recordLockBudgets();

    await markSidekickShopifyIndexIncomplete(SHOP);
    await markSidekickShopifyIndexIncomplete(SHOP, new Date(), "inline");

    expect(recorded.callCount()).toBe(2);
    expect(recorded.keyOf(0)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(workerBudget);
    expect(recorded.keyOf(1)).toBe(`sidekick:SHOPIFY:${SHOP}`);
    expect(recorded.optionsOf(1)).toEqual(inlineBudget);
  });

  it("puts clearSidekickSquareIndex on sidekick:SQUARE with the worker budget", async () => {
    // The Square-side twin of the three writers above: it BLOCKS on
    // sidekick:SQUARE:<shop>, which the Square flip holds for up to
    // SIDEKICK_FLIP_TIMEOUT_MS. Budgeted like a worker write — see the
    // no-callers test below for why that is not yet a complete recovery story.
    const recorded = recordLockBudgets();

    await clearSidekickSquareIndex(SHOP);

    expect(recorded.callCount()).toBe(1);
    expect(recorded.keyOf(0)).toBe(`sidekick:SQUARE:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(workerBudget);
  });

  it("puts recordShopInstallation on shop-lifecycle with the lifecycle budget", async () => {
    const recorded = recordLockBudgets();

    await recordShopInstallation(SHOP);

    expect(recorded.callCount()).toBe(1);
    expect(recorded.keyOf(0)).toBe(`shop-lifecycle:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
  });

  it("puts teardownShop on shop-lifecycle with the lifecycle budget", async () => {
    const recorded = recordLockBudgets();

    await teardownShop(SHOP, { reason: "uninstall", triggeredAt: new Date() });

    expect(recorded.callCount()).toBe(1);
    expect(recorded.keyOf(0)).toBe(`shop-lifecycle:${SHOP}`);
    expect(recorded.optionsOf(0)).toEqual(SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
  });
});

// -----------------------------------------------------------------------
// STRUCTURAL NETS. Neither of these is a behavioural assertion, and both say so
// at the point of failure: they exist because the behavioural tests above can
// only cover call sites somebody remembered to add, and the two failures this
// package closes were both omissions rather than wrong numbers.
const APP_DIR = path.join(process.cwd(), "app");

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry)) {
      found.push(full);
    }
  }
  return found;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("structural completeness of the lock-budget audit", () => {
  it("never opens a lockShopLifecycle transaction without the lifecycle budget", () => {
    // STRUCTURAL, NOT BEHAVIOURAL. Two lifecycle call sites (disconnectSquareData,
    // seedReconciliationSchedules) do I/O before their transaction opens, so the
    // $transaction spy above cannot drive them without a database. This is the
    // coarse net for them: in any file that takes the lifecycle lock, the budget
    // constant must appear at least as often as the lock does. It cannot prove
    // the constant is on the RIGHT transaction; it can prove that adding a new
    // lifecycle-locking transaction with no budget at all fails here.
    const offenders: string[] = [];
    for (const file of sourceFiles(APP_DIR)) {
      const text = readFileSync(file, "utf8");
      const locks = occurrences(text, "lockShopLifecycle(tx");
      if (locks === 0) continue;
      const budgets = occurrences(text, "SHOP_LIFECYCLE_TRANSACTION_OPTIONS");
      if (budgets < locks) {
        offenders.push(
          `${path.relative(process.cwd(), file)}: ${locks} lock(s), ${budgets} budget reference(s)`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps clearSidekickSquareIndex caller-free until someone gives it a recovery story", () => {
    // IT RUNS ON THE WORKER BUDGET, WHICH IS ONLY SAFE BEHIND A DURABLE ROW.
    // A worker-budget write behind a Square flip that outlasts lock_timeout is
    // cancelled by Postgres with 55P03; the three Shopify writers survive that
    // because a WebhookInbox row replays them. This function has no such backing, and "nothing is awaiting
    // an HTTP response" is not a replay guarantee — it only means the failure is
    // silent.
    //
    // So the first production caller MUST do one of two things before this test
    // is relaxed: call it from something holding a durable queue row (WebhookInbox
    // or a SyncJob, whose failure handling replays a 55P03 or a P2028), or give
    // it an
    // explicit write path with its own documented fallback the way the Catalog
    // eviction did (app/routes/app.catalog.tsx). Adding a caller and deleting
    // this test without doing either is the regression it exists to catch.
    const callers = sourceFiles(APP_DIR)
      .filter((file) => occurrences(readFileSync(file, "utf8"), "clearSidekickSquareIndex(") > 0)
      .map((file) => path.relative(process.cwd(), file));
    expect(
      callers,
      "clearSidekickSquareIndex gained a caller; give it a durable-replay owner " +
        "or an explicit write path first (see the comment above this assertion)",
    ).toEqual(["app/.server/sidekick-read-model.ts"]);
  });
});
