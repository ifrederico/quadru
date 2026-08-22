import { vi } from "vitest";

// A hand-rolled Prisma mock shared by every test file (via
// `vi.mock("../app/db.server", () => ({ default: createPrismaMock() }))`).
// Every model method the modules under test call is a vi.fn() with a
// permissive default implementation, so a test that doesn't care about a
// particular call's return value doesn't need to stub it — it only needs to
// assert on `.mock.calls`. $transaction actually runs its array/callback
// argument (instead of just recording it), so code under test behaves the
// same way it would against a real client.
//
// Reset between tests with `vi.resetAllMocks()` (wired up globally in
// tests/setup.ts) — in Vitest (unlike Jest) that restores the default
// implementations passed to `vi.fn(impl)` below (rather than replacing them
// with a no-op) while also wiping call history and any test-local
// mockResolvedValue/mockImplementation overrides.

function idSequence(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

export function createPrismaMock() {
  const nextItemId = idSequence("mock-item");
  const nextVariationId = idSequence("mock-variation");
  const nextCategoryId = idSequence("mock-category");
  const nextLocationId = idSequence("mock-location");
  const nextLogId = idSequence("mock-log");
  const nextConnectionId = idSequence("mock-connection");
  const nextProductLinkId = idSequence("mock-product-link");
  const nextSyncEventId = idSequence("mock-sync-event");
  const nextSavedViewId = idSequence("mock-saved-view");
  const nextProviderOperationId = idSequence("mock-provider-operation");
  const nextWebhookInboxId = idSequence("mock-webhook-inbox");
  const nextOAuthStateId = idSequence("mock-oauth-state");
  const nextSyncJobId = idSequence("mock-sync-job");
  const nextComplianceDataRequestId = idSequence(
    "mock-compliance-data-request",
  );
  const nextGiftCardTransferId = idSequence("mock-gift-card-transfer");

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let heldLock: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let heldSyncLock: any = null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prisma: any = {
    squareItem: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextItemId(),
        ...(args?.create ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      count: vi.fn(async () => 0),
    },
    squareVariation: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextVariationId(),
        ...(args?.create ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    squareCategory: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextCategoryId(),
        ...(args?.create ?? {}),
      })),
      // The revision-guarded write (to-do.md P2-6.1) tries updateMany first and
      // falls through to findUnique -> upsert when nothing matched. Both default
      // to "no such row", i.e. the first-sighting path.
      updateMany: vi.fn(async () => ({ count: 0 })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    squareLocation: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextLocationId(),
        ...(args?.create ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    refreshLog: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextLogId(),
        startedAt: new Date(),
        status: "RUNNING",
        ...(args?.data ?? {}),
      })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    // The refresh lease (P2-7.2) is stateful in a way the other models aren't:
    // the refresh engine renews it between phases and re-checks its fencing
    // token inside every write transaction, so a mock that always answered
    // "not yours" would abort every refresh. `heldLock` is the one RefreshLock
    // row, driven by the raw acquire statement below (see $queryRaw) and by
    // these model methods:
    //   - updateMany  renew / release, guarded on (shop, ownerId, fencingToken)
    //   - findUnique  liveness read (getLatestRefreshLog)
    //   - deleteMany  teardown / cache wipe
    // Tests that want contention seed `heldLock` through a live lease (see
    // tests/refresh-lock.test.ts) rather than stubbing individual calls.
    refreshLock: {
      create: vi.fn(async (args: AnyRecord) => {
        heldLock = {
          lockedAt: new Date(),
          fencingToken: 1n,
          leaseUntil: new Date(Date.now() + 60_000),
          heartbeatAt: new Date(),
          ...(args?.data ?? {}),
        };
        return heldLock;
      }),
      updateMany: vi.fn(async (args: AnyRecord) => {
        const where = args?.where ?? {};
        if (
          !heldLock ||
          (where.shop !== undefined && heldLock.shop !== where.shop) ||
          (where.ownerId !== undefined && heldLock.ownerId !== where.ownerId) ||
          (where.fencingToken !== undefined &&
            heldLock.fencingToken !== where.fencingToken)
        ) {
          return { count: 0 };
        }
        heldLock = { ...heldLock, ...(args?.data ?? {}) };
        return { count: 1 };
      }),
      delete: vi.fn(async () => {
        heldLock = null;
        return {};
      }),
      deleteMany: vi.fn(async () => {
        heldLock = null;
        return { count: 0 };
      }),
      findUnique: vi.fn(async () => heldLock),
    },
    // Durable catalog-refresh trigger (P1-2.4) — the persistent replacement for
    // the old in-memory debounce timer. Defaults to an empty queue.
    squareRefreshTrigger: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Durable periodic-reconciliation schedule (P1-2.5). Defaults to no
    // connections and an empty schedule table.
    reconciliationSchedule: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    squareConnection: {
      findUnique: vi.fn(async () => null),
      // "Is any OTHER shop still connected to this Square merchant?" — teardown's
      // exclusivity probe before it deletes merchant-keyed WebhookInbox rows.
      // Defaults to "no other shop", the single-install case.
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextConnectionId(),
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    squareOAuthState: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextOAuthStateId(),
        userId: null,
        returnPath: null,
        consumedAt: null,
        createdAt: new Date(),
        ...(args?.data ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    shopSettings: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      // The scopes_update webhook writes conditionally (ensure-row createMany +
      // guarded updateMany inside a transaction) rather than through upsert, so
      // an ordering check can decline a stale delivery — see
      // setShopifyGrantedScopesIfNewer. updateMany defaults to "matched", i.e.
      // the accepted-observation path.
      create: vi.fn(async (args: AnyRecord) => ({ ...(args?.data ?? {}) })),
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    giftCardTransfer: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextGiftCardTransferId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        completedAt: null,
        error: null,
        ...(args?.data ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      // Guarded status transitions require count === 1 to fire, so the default
      // is "matched" — a test asserting the race path overrides it to 0.
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      count: vi.fn(async () => 0),
    },
    shopInstallation: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async (args: AnyRecord) => ({
        generation: 1,
        installedAt: new Date(),
        uninstalledAt: null,
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      // Declares `args` (unused at runtime) so teardown tests can read the
      // recorded uninstall evidence off `.mock.calls[0][0]`.
      updateMany: vi.fn(async (args: AnyRecord) => {
        void args;
        return { count: 0 };
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    shopBillingState: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    productLink: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextProductLinkId(),
        ...(args?.data ?? {}),
      })),
      createManyAndReturn: vi.fn(async (args: AnyRecord) => {
        const data = Array.isArray(args?.data) ? args.data : [args?.data];
        return data
          .filter(Boolean)
          .map((row: AnyRecord) => ({ id: nextProductLinkId(), ...row }));
      }),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    variantLink: {
      createMany: vi.fn(async (args: AnyRecord) => ({
        count: Array.isArray(args?.data) ? args.data.length : 1,
      })),
      // How many ACTIVE links a confirmed reconcile job will consider — the
      // progress total frozen on the SyncJob row (P2-8.2).
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    platformRule: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    pendingSquareExport: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async (args: AnyRecord) => ({ ...(args?.data ?? {}) })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    providerOperation: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextProviderOperationId(),
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextProviderOperationId(),
        ...(args?.data ?? {}),
      })),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    webhookInbox: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextWebhookInboxId(),
        sourceOccurredAt: null,
        receivedAt: new Date(),
        status: "PENDING",
        attempts: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
        leaseToken: null,
        nextAttemptAt: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(args?.data ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Durable job queue (P2-8.1). Defaults to an empty queue, so a worker loop
    // started in an unrelated test simply finds nothing to run.
    syncJob: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextSyncJobId(),
        status: "PENDING",
        attempts: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
        leaseToken: null,
        nextAttemptAt: null,
        progressTotal: 0,
        progressDone: 0,
        progressCursor: null,
        progressMessage: null,
        lastError: null,
        startedAt: null,
        finishedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(args?.data ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    syncJobLinkResult: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    catalogCountsDay: {
      upsert: vi.fn(async (args: AnyRecord) => ({ ...(args?.create ?? {}) })),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Rolled-up daily retention aggregate (P3-13.1). Defaults to a no-op upsert
    // so the sweep can roll rows up without a per-test stub.
    syncRetentionDay: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    analyticsSalesLine: {
      createMany: vi.fn(async (args: AnyRecord) => ({
        count: args?.data?.length ?? 0,
      })),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      groupBy: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    analyticsRedactedOrder: {
      createMany: vi.fn(async (args: AnyRecord) => ({
        count: args?.data?.length ?? 0,
      })),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    complianceDataRequest: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        id: nextComplianceDataRequestId(),
        status: "OPEN",
        summaryGeneratedAt: null,
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      update: vi.fn(async (args: AnyRecord) => ({
        id: "mock-compliance-data-request",
        status: "OPEN",
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    analyticsCategoryLink: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      delete: vi.fn(async (args: AnyRecord) => ({ ...(args?.where ?? {}) })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    analyticsSourceState: {
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Singleton retention schedule (P3-13.1). Defaults to "not due yet" via a
    // null findUnique so a drain in an unrelated test simply seeds and returns.
    retentionSchedule: {
      upsert: vi.fn(async (args: AnyRecord) => ({ ...(args?.create ?? {}) })),
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    sidekickSkuEntry: {
      createMany: vi.fn(async (args: AnyRecord) => ({
        count: Array.isArray(args?.data) ? args.data.length : 1,
      })),
      findMany: vi.fn(async () => []),
      // The recommendation path aggregates in SQL: one groupBy for the shop's
      // category label space, one for the deduplicated, scope-filtered sample.
      groupBy: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      count: vi.fn(async () => 0),
    },
    // Off-to-the-side staging area for a read-model generation being built
    // (to-do.md P2-10.4). A sweep / Square rebuild stages its rows here, then
    // flips them into sidekickSkuEntry with a $executeRaw INSERT ... SELECT.
    sidekickStage: {
      createMany: vi.fn(async (args: AnyRecord) => ({
        count: Array.isArray(args?.data) ? args.data.length : 1,
      })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      count: vi.fn(async () => 0),
    },
    // Per-product webhook revisions (to-do.md P2-6.2). "No row" and "no product
    // patched after this snapshot" are the defaults, i.e. the uncontended path
    // where a sweep publishes everything it swept.
    sidekickProductRevision: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    sidekickReadState: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Durable last-known Shopify variant sweep (P2-8.3). Defaults to "no
    // snapshot yet", so a cold getVariantSweep serves an empty syncing
    // placeholder and queues a rebuild — the fresh-install path.
    shopifyCatalogSnapshot: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async (args: AnyRecord) => ({
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    session: {
      findFirst: vi.fn(async () => ({ id: "mock-session" })),
      // app/scopes_update mirrors the delivered grant onto Session.scope, the
      // library's own re-auth signal — via updateMany inside the same
      // transaction as the ShopSettings recency decision.
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    savedView: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextSavedViewId(),
        ...(args?.data ?? {}),
      })),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: AnyRecord) => ({
        ...(args?.where ?? {}),
        ...(args?.data ?? {}),
      })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    syncEvent: {
      create: vi.fn(async (args: AnyRecord) => ({
        id: nextSyncEventId(),
        createdAt: new Date(),
        ...(args?.data ?? {}),
      })),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Mirrors refreshLock's statefulness (see comment above) — reconcileInventory
    // checks ownership mid-run the same way a refresh does.
    syncLock: {
      create: vi.fn(async (args: AnyRecord) => {
        heldSyncLock = { lockedAt: new Date(), ...(args?.data ?? {}) };
        return heldSyncLock;
      }),
      delete: vi.fn(async () => {
        heldSyncLock = null;
        return {};
      }),
      deleteMany: vi.fn(async () => {
        heldSyncLock = null;
        return { count: 0 };
      }),
      findUnique: vi.fn(async () => heldSyncLock),
      // The reconcile heartbeats lockedAt at every ownership check, guarded on
      // (shop, syncLogId) — a lock already stolen matches nothing.
      updateMany: vi.fn(async (args: AnyRecord) => {
        if (!heldSyncLock) return { count: 0 };
        heldSyncLock = { ...heldSyncLock, ...(args?.data ?? {}) };
        return { count: 1 };
      }),
    },
  };

  // Raw SQL can't be interpreted by a mock, so tests stub the rows a given
  // query should return. Defaults to empty, which applyInventoryCounts reads as
  // "variation not cached".
  //
  // The two exceptions are the refresh lease statements (P2-7.2), which the
  // engine deliberately expresses as raw SQL — acquisition has to be ONE
  // conditional INSERT ... ON CONFLICT, and the write fence has to take a row
  // lock. They are interpreted here against `heldLock` so a refresh under test
  // behaves like one against Postgres: it acquires, renews, fences its writes,
  // and loses the lease to a stealer exactly when a real one would.
  // The parameter positions below mirror acquireRefreshLease/
  // assertFencingTokenHeld in app/.server/square/refresh.ts.
  prisma.$queryRaw = vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = Array.isArray(strings) ? strings.join("?") : "";

      if (sql.includes('INSERT INTO "RefreshLock"')) {
        const [, shop, refreshLogId, ownerId, tokenFloor, lockedAt, leaseUntil] =
          values;
        const now = lockedAt as Date;
        // ON CONFLICT ... WHERE "leaseUntil" <= now: a live lease wins.
        if (
          heldLock &&
          heldLock.shop === shop &&
          heldLock.leaseUntil instanceof Date &&
          heldLock.leaseUntil.getTime() > now.getTime()
        ) {
          return [];
        }
        const stolenFromLogId = heldLock?.refreshLogId ?? null;
        const fencingToken =
          heldLock && typeof heldLock.fencingToken === "bigint"
            ? heldLock.fencingToken + 1n > (tokenFloor as bigint)
              ? heldLock.fencingToken + 1n
              : (tokenFloor as bigint)
            : (tokenFloor as bigint);
        heldLock = {
          shop,
          refreshLogId,
          ownerId,
          fencingToken,
          lockedAt,
          leaseUntil,
          heartbeatAt: lockedAt,
        };
        return [{ fencingToken, stolenFromLogId }];
      }

      if (sql.includes('FROM "RefreshLock"') && sql.includes("FOR SHARE")) {
        const [shop, ownerId, fencingToken] = values;
        const held =
          heldLock &&
          heldLock.shop === shop &&
          heldLock.ownerId === ownerId &&
          heldLock.fencingToken === fencingToken;
        return held ? [{ held: 1 }] : [];
      }

      // The sidekick writers' non-blocking lock probe (tryLockSidekickSource).
      // A mock has no other transaction to contend with, so the permissive
      // default is "acquired" — an "inline" write behaves exactly like a
      // "worker" one, which is also what happens against Postgres when no flip
      // is running. A test exercising the declined path answers this statement
      // itself (mockResolvedValueOnce([])); real contention is covered by the
      // env-gated PostgreSQL suite.
      if (sql.includes("pg_try_advisory_xact_lock")) {
        return [{ acquired: true }];
      }

      return [];
    },
  );
  // Write-side raw SQL (syncLocationsLabels) — returns an affected-row count.
  prisma.$executeRaw = vi.fn(async () => 0);

  // Seed / read the one RefreshLock row directly. Contention and steal tests
  // need a lease that predates the code under test; there is no model call
  // that creates one any more (acquisition is the raw statement above), so
  // they set the row here. `leaseUntil` in the future == a live holder.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prisma.__seedRefreshLease = (row: AnyRecord | null) => {
    heldLock = row;
  };
  prisma.__refreshLease = () => heldLock;

  // The staged-generation flip (to-do.md P2-10.4) copies staged rows into
  // sidekickSkuEntry with a server-side INSERT ... SELECT. A mock cannot run
  // SQL, so this records the call and reports zero rows affected; the true
  // end-to-end flip is covered by the env-gated PostgreSQL tests.
  prisma.$executeRaw = vi.fn(async () => 0);

  prisma.$transaction = vi.fn(async (arg: unknown) =>
    Array.isArray(arg)
      ? Promise.all(arg)
      : // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (arg as (tx: any) => unknown)(prisma),
  );

  return prisma;
}

export type PrismaMock = ReturnType<typeof createPrismaMock>;

// The mock is intentionally untyped (see AnyRecord above), so a callback
// passed to e.g. `db.refreshLog.update.mock.calls.find(...)` has no
// contextual signature to infer its parameter type from. Annotate such
// callback parameters with this alias instead of leaving them as implicit
// `any` (which `tsc --noEmit` flags under `strict`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PrismaCallArgs = any;
