import { describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// The handler is the only place a confirmed baseline may be stamped, so the
// engine and the setter are both injected: these tests are about the DECISION,
// not about Shopify/Square IO.
import {
  BASELINE_REGIME_CHANGED_MESSAGE,
  runReconcileInventoryJob,
  type ReconcileJobDeps,
} from "../app/.server/reconcile-job";
import type { ReviewedSyncRegime } from "../app/.server/shop-settings";
import { SyncJobTerminalError } from "../app/.server/sync-jobs";
import type {
  ReconcileOutcome,
  ReconcileProgressReporter,
} from "../app/.server/shopify/inventory-sync";
import type { LeasedSyncJob, SyncJobContext } from "../app/.server/sync-jobs";

const SHOP = "shop-a.myshopify.com";

function job(reviewedAuthority: "SQUARE" | "SHOPIFY" = "SQUARE"): LeasedSyncJob {
  return {
    id: "job-1",
    type: "RECONCILE_INVENTORY",
    shop: SHOP,
    idempotencyKey: "reconcile:token-1",
    reviewedAuthority,
    reviewedSquareLocationId: "LOC1",
    reviewedShopifyLocationGid: "gid://shopify/Location/1",
    reviewedAt: new Date(),
    squareConnectionGeneration: new Date(),
    catalogSnapshotAt: null,
    sourceSnapshotId: null,
    status: "PROCESSING",
    attempts: 1,
    leaseOwner: "owner-1",
    leaseToken: "token-1",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    nextAttemptAt: null,
    progressTotal: 3,
    progressDone: 0,
    progressCursor: null,
    progressMessage: null,
    lastError: null,
    startedAt: new Date(),
    finishedAt: null,
    createdAt: new Date(),
  };
}

/** What the reviewed job fixture above freezes, and therefore what the handler
 *  must hand the compare-and-set stamp. */
function reviewedRegime(
  inventoryAuthority: "SQUARE" | "SHOPIFY" = "SQUARE",
): ReviewedSyncRegime {
  return {
    inventoryAuthority,
    squareSyncLocationId: "LOC1",
    shopifyLocationGid: "gid://shopify/Location/1",
  };
}

interface Harness {
  context: SyncJobContext;
  deps: ReconcileJobDeps;
  /** Every stamp ATTEMPT, with the regime it was attempted under — an attempt
   *  that matched no row still lands here, which is how the race test tells
   *  "refused" apart from "never tried". */
  stamped: Array<{ shop: string; reviewed: ReviewedSyncRegime }>;
  cleared: string[];
  progress: Array<Record<string, unknown>>;
  /** Structured records the handler logged. This is where OPERATOR detail
   *  belongs: a thrown SyncJobTerminalError's message ends up in
   *  SyncJob.lastError, which Settings renders verbatim to the MERCHANT. */
  logs: Array<Record<string, unknown>>;
  reconcileOptions: () => {
    allowUnenabled?: boolean;
    onProgress?: ReconcileProgressReporter;
  };
}

/** A shop that granted the released Shopify scope set. The handler re-reads
 *  the grant before reconciling, so every harness needs one. */
const GRANTED_SCOPES = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
];

function harness(
  outcome: ReconcileOutcome,
  leaseHeld = true,
  grantedScopes: string[] = GRANTED_SCOPES,
  reviewedAuthority: "SQUARE" | "SHOPIFY" = "SQUARE",
  /** Rows the compare-and-set stamp reports. 0 = the shop left the reviewed
   *  regime while the reconcile ran. */
  stampedRows = 1,
): Harness {
  const stamped: Array<{ shop: string; reviewed: ReviewedSyncRegime }> = [];
  const cleared: string[] = [];
  const progress: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  let captured: {
    allowUnenabled?: boolean;
    onProgress?: ReconcileProgressReporter;
  } = {};

  const context = {
    job: job(reviewedAuthority),
    // Only reportProgress and log are exercised here.
    db: undefined as never,
    reportProgress: vi.fn(async (update: Record<string, unknown>) => {
      progress.push(update);
      return leaseHeld;
    }),
    recordLinkResults: vi.fn(async () => {}),
    alreadyRecordedLinkIds: vi.fn(async () => new Set<string>()),
    log: vi.fn((record: Record<string, unknown>) => {
      logs.push(record);
    }),
  } as unknown as SyncJobContext;

  const deps: ReconcileJobDeps = {
    readGrantedScopes: async () => grantedScopes,
    reconcile: vi.fn(async (_shop: string, options = {}) => {
      captured = options;
      // Drive the reporter the way a real run would, so progress plumbing is
      // covered rather than assumed.
      await options.onProgress?.({ done: 0, total: 3 });
      await options.onProgress?.({ done: 3, total: 3 });
      return outcome;
    }),
    stampBaseline: async (shop: string, reviewed: ReviewedSyncRegime) => {
      stamped.push({ shop, reviewed });
      return stampedRows;
    },
    clearComparisonCache: (shop: string) => {
      cleared.push(shop);
    },
  };

  return {
    context,
    deps,
    stamped,
    cleared,
    progress,
    logs,
    reconcileOptions: () => captured,
  };
}

describe("reconcile job handler (P2-8.2)", () => {
  it("stamps the baseline only after a completed, error-free run", async () => {
    const h = harness({ status: "completed", pushed: 3, errors: 0 });

    await runReconcileInventoryJob(h.context, h.deps);

    // Stamped for the regime the job froze at confirm time, never for whatever
    // the shop happens to hold now.
    expect(h.stamped).toEqual([{ shop: SHOP, reviewed: reviewedRegime() }]);
    expect(h.cleared).toEqual([SHOP]);
    // The baseline runs before the enable toggle unlocks; every other gate
    // (mapping, Square scope) still lives in the engine.
    expect(h.reconcileOptions().allowUnenabled).toBe(true);
  });

  it("publishes real progress for the UI to poll", async () => {
    const h = harness({ status: "completed", pushed: 3, errors: 0 });

    await runReconcileInventoryJob(h.context, h.deps);

    expect(h.progress).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ done: 0, total: 3 }),
        expect.objectContaining({ done: 3, total: 3 }),
      ]),
    );
  });

  it("does NOT stamp a baseline when the run reported errors, and retries", async () => {
    const h = harness({ status: "completed", pushed: 1, errors: 2 });

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    // Retryable, not terminal: re-asserting the authoritative side is
    // idempotent by value, so the queue may try again before dead-lettering.
    expect(error).not.toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
  });

  it("does NOT stamp a baseline when the sync lock was busy", async () => {
    // "busy" also carries zero errors; treating it as a clean run would unlock
    // automatic sync on a baseline that never happened.
    const h = harness({ status: "busy", pushed: 0, errors: 0 });

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
  });

  it("dead-letters without stamping when the mapping went away before the run", async () => {
    const h = harness({ status: "not_configured", pushed: 0, errors: 0 });

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
  });

  it("dead-letters without stamping when an operator suspended the shop before the run", async () => {
    // The containment case (docs/deployment.md). A queued baseline is exactly
    // what an operator is trying to stop, so "suspended" must be TERMINAL: a
    // retry that merely waits out the hold would resume writing a diff nobody
    // re-reviewed the moment it is cleared. And no baseline stamp, or a run
    // that never happened would unlock automatic sync.
    const h = harness({ status: "suspended", pushed: 0, errors: 0 });

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
    expect(h.cleared).toEqual([]);
  });

  it("dead-letters without stamping when the subscription was cancelled before the run", async () => {
    // A durable job can wait — and keep retrying — right across a cancellation,
    // so the engine re-checks the entitlement on the allowUnenabled path and
    // reports it here. Terminal for the same reason "suspended" is: waiting for
    // a plan and then resuming would apply a diff nobody re-reviewed. And no
    // baseline stamp, or a run that was never entitled to write would unlock
    // automatic sync.
    const h = harness({ status: "billing_denied", pushed: 0, errors: 0 });

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
    expect(h.cleared).toEqual([]);
  });

  it("dead-letters and stamps no baseline when Shopify scopes were revoked between confirm and execution", async () => {
    // The merchant confirmed a review, then pulled the app's permissions in
    // the Shopify admin while the job sat in the queue. A confirmation only
    // authorizes a write under the conditions that held when it was given, so
    // this must not retry into the same wall — and above all must not stamp a
    // baseline, because a stamped baseline unlocks automatic sync for a shop
    // whose sync provably cannot write.
    const h = harness({ status: "completed", pushed: 3, errors: 0 }, true, [
      "read_products",
      "read_inventory",
      "read_locations",
    ]);

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    expect(error).toBeInstanceOf(SyncJobTerminalError);
    expect(h.stamped).toEqual([]);
    expect(h.cleared).toEqual([]);
    // Refused at the door: the engine is never asked to reconcile.
    expect(h.deps.reconcile).not.toHaveBeenCalled();
  });

  it("runs a SHOPIFY-authority baseline without write_inventory, because it writes Square only", async () => {
    // runShopifyAuthorityReconciliation reads Shopify's per-location levels
    // and asserts them onto SQUARE as PHYSICAL_COUNTs, explicitly skipping
    // ensureItemsTracked: not one Shopify inventory mutation. Dead-lettering
    // it over a missing write_inventory would refuse a merchant's baseline
    // for a permission the run never uses, and no baseline means the toggle
    // never unlocks.
    const h = harness(
      { status: "completed", pushed: 3, errors: 0 },
      true,
      ["read_products", "read_inventory", "read_locations"],
      "SHOPIFY",
    );

    await runReconcileInventoryJob(h.context, h.deps);

    expect(h.stamped).toEqual([
      { shop: SHOP, reviewed: reviewedRegime("SHOPIFY") },
    ]);
    expect(h.deps.reconcile).toHaveBeenCalled();
  });

  it("dead-letters without confirming a baseline when the reviewed regime changed mid-run", async () => {
    // THE RACE (audit finding 19). The merchant confirmed regime A, the
    // reconcile ran for minutes, and while it ran they switched their primary
    // source — or their location pair — to regime B. Those setters already
    // cleared baselineConfirmedAt and forced sync off. The stamp is a
    // compare-and-set on regime A, so it matches no row.
    //
    // Stamping anyway (what the bare upsert did) re-confirmed the baseline the
    // merchant had just invalidated, and because the enable gate only asks
    // whether baselineConfirmedAt is non-null, that left them able to switch on
    // a sync for an authority and a location pair nobody ever reviewed.
    const h = harness(
      { status: "completed", pushed: 3, errors: 0 },
      true,
      GRANTED_SCOPES,
      "SQUARE",
      0,
    );

    const error = await runReconcileInventoryJob(h.context, h.deps).catch(
      (thrown) => thrown,
    );

    // Terminal, like every other consent drift: a retry cannot put the old
    // regime back, so the merchant reviews again under the new one.
    expect(error).toBeInstanceOf(SyncJobTerminalError);
    // The stamp was ATTEMPTED under the reviewed regime, and refused by the
    // database — not skipped by a branch that guessed.
    expect(h.stamped).toEqual([{ shop: SHOP, reviewed: reviewedRegime() }]);
    expect(h.cleared).toEqual([]);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        event: "reconcile-job-regime-changed-before-stamp",
        jobId: "job-1",
        shop: SHOP,
      }),
    );
  });

  it("keeps running when a progress write is fenced out — progress is not a control path", async () => {
    const h = harness({ status: "completed", pushed: 3, errors: 0 }, false);

    await runReconcileInventoryJob(h.context, h.deps);

    expect(h.stamped).toEqual([{ shop: SHOP, reviewed: reviewedRegime() }]);
    expect(h.context.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "reconcile-progress-fenced" }),
    );
  });
});

// -----------------------------------------------------------------------
// Every SyncJobTerminalError message this handler throws is MERCHANT-FACING.
// failQueueRow (app/.server/durable-queue.ts) copies the thrown message into
// SyncJob.lastError, and app/routes/app.settings.tsx renders lastError
// UNMODIFIED in a critical banner inside the Review-and-sync modal. So the
// audience for these strings is the merchant sitting in the modal, not the
// operator reading the queue.
//
// What that rules out, and what these tests pin:
//   * no internal identifiers (database columns, job ids, shop domains). A
//     merchant cannot act on "ShopSettings.inventorySyncSuspendedAt", and their
//     own domain read back at them is noise.
//   * no third person. "The merchant must reopen Quadru" is a sentence written
//     about the reader.
// The operator's version of the same fact goes to the structured log, which is
// where an incident is reconstructed from anyway.
// -----------------------------------------------------------------------

/** Runs the handler and returns the thrown terminal error's message. */
async function terminalMessage(h: Harness): Promise<string> {
  const error = await runReconcileInventoryJob(h.context, h.deps).catch(
    (thrown) => thrown,
  );
  expect(error).toBeInstanceOf(SyncJobTerminalError);
  return (error as SyncJobTerminalError).message;
}

/** The internals that must never reach a merchant's banner. SHOP and the job
 *  id come from the fixture; the column name is the specific leak that shipped. */
const OPERATOR_ONLY = [
  "ShopSettings",
  "inventorySyncSuspendedAt",
  "inventorySyncEnabled",
  SHOP,
  "job-1",
  "the merchant",
];

/** Claims no terminal message may make. A job reaches RETRYABLE through the
 *  errors>0 throw, AFTER a sweep that committed its successful batches — so a
 *  later terminal message (a suspended retry, a consent refusal, the runbook's
 *  hand-cancel) speaks for a job whose earlier attempt may have moved stock.
 *  "didn't finish" / "was stopped" are what any attempt can guarantee;
 *  "nothing changed" is not. */
const ABSOLUTE_CLAIMS = ["Nothing was changed", "nothing was synced", "Nothing was synced"];

function expectMerchantFacing(message: string): void {
  for (const fragment of OPERATOR_ONLY) {
    expect(message).not.toContain(fragment);
  }
  for (const claim of ABSOLUTE_CLAIMS) {
    expect(message).not.toContain(claim);
  }
}

describe("terminal failure messages are written for the merchant who reads them", () => {
  it("the suspension message says what confirm-sync says, and names no column", async () => {
    // One hold, one voice. app/routes/app.settings.tsx refuses a suspended shop
    // BEFORE consuming the preview token with "Inventory sync is paused for this
    // store while we look into a problem…"; a merchant whose job was already
    // queued must not be told something different about the same hold.
    const h = harness({ status: "suspended", pushed: 0, errors: 0 });

    const message = await terminalMessage(h);

    expect(message).toBe(
      "Inventory sync is paused for this store while we look into a problem, so this sync didn't finish. Review and sync again once it resumes, or contact support.",
    );
    expectMerchantFacing(message);
    // The operator detail did not vanish, it moved.
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        event: "reconcile-job-suspended",
        jobId: "job-1",
        shop: SHOP,
        detail: expect.stringContaining("inventorySyncSuspendedAt"),
      }),
    );
  });

  it("the subscription message tells the merchant what to do, and names no gate", async () => {
    const h = harness({ status: "billing_denied", pushed: 0, errors: 0 });

    const message = await terminalMessage(h);

    expect(message).toBe(
      "An active subscription is required to sync inventory, so this sync didn't finish. Choose a plan, then run Review and sync again.",
    );
    expectMerchantFacing(message);
    // The operator detail did not vanish, it moved.
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        event: "reconcile-job-billing-denied",
        jobId: "job-1",
        shop: SHOP,
        detail: expect.stringContaining("CONFIRMED denial"),
      }),
    );
  });

  it("the changed-mapping message points at Settings instead of naming the shop", async () => {
    const h = harness({ status: "not_configured", pushed: 0, errors: 0 });

    const message = await terminalMessage(h);

    expectMerchantFacing(message);
    expect(message).toContain("Settings");
    expect(h.logs).toContainEqual(
      expect.objectContaining({ event: "reconcile-job-not-configured" }),
    );
  });

  it("the changed-settings message blames neither half of the regime, because it cannot know which moved", async () => {
    // A compare-and-set over the whole reviewed regime learns only that the
    // row stopped matching. Reusing the location-pairing sentence would tell a
    // merchant who flipped their primary source to go check their locations.
    const h = harness(
      { status: "completed", pushed: 3, errors: 0 },
      true,
      GRANTED_SCOPES,
      "SQUARE",
      0,
    );

    const message = await terminalMessage(h);

    expect(message).toBe(BASELINE_REGIME_CHANGED_MESSAGE);
    expectMerchantFacing(message);
    expect(message).toContain("Settings");
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        event: "reconcile-job-regime-changed-before-stamp",
      }),
    );
  });

  it("the revoked-scope message says what confirm-sync says, in the second person", async () => {
    const h = harness({ status: "completed", pushed: 3, errors: 0 }, true, [
      "read_products",
      "read_inventory",
      "read_locations",
    ]);

    const message = await terminalMessage(h);

    expectMerchantFacing(message);
    // The actionable half of the sentence confirm-sync already shows for this
    // condition: reopen the app from the admin and approve.
    expect(message).toContain("Open Quadru from the Shopify admin");
    expect(h.logs).toContainEqual(
      expect.objectContaining({ event: "reconcile-job-write-scope-missing" }),
    );
  });
});
