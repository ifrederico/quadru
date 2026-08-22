// -----------------------------------------------------------------------
// Durable webhook-inbox worker (to-do.md P1-2.3).
//
// Drains the WebhookInbox rows that the provider routes durably accepted
// (P1-2.1/2.2) and routes each one to the SAME processing logic the routes ran
// inline — product update/delete handling and the Square catalog/inventory
// event handlers — so a delivery that the best-effort inline fast path missed
// (a crash between "durably accepted" and "processed", a transient failure the
// inline path swallowed, or any row that never reached processing) is still
// carried to completion.
//
// ONE DURABLE LEADER ONLY. Every app process participates in a PostgreSQL
// lease election, but only the current fenced owner starts these loops.
// That topology remains load-bearing: coordination of the INBOX ROWS is
// database-backed (below), while the downstream EFFECTS a row triggers are not.
// applyShopifyLevelToSquare serialises per link through a process-local Map
// mutex (withLinkLock in shopify/inventory-sync.ts), and echo suppression uses
// an in-process recent-push registry. Simultaneous worker leaders would share
// neither and could double-apply stock.
//
// The durable leader lease prevents that topology during normal operation and
// fails over after expiry. It is not a claim that downstream provider effects
// are themselves fenced: a process paused inside external I/O cannot have that
// call cancelled when its lease expires. Keep one active leader as the safety
// model; moving link locks and echo state into the database remains the work
// required before active-active workers can be treated as a scaling knob.
//
// What the database-backed coordination below DOES buy: crash-resume, at-most-
// once claiming of a row, and safe lease recovery after a restart (the new
// process legitimately steals the dead one's expired leases).
//
//  - CLAIM is an atomic compare-and-set. A candidate row is re-`updateMany`d
//    guarded on the EXACT state we observed (status + the lease token we saw +,
//    for a steal, its expired lease). count === 1 means we won the claim; a
//    concurrent worker that already moved the row makes our update match zero
//    rows and we skip it. This is the same guarded-transition shape as
//    acquireRefreshLock and the ProviderOperation ledger.
//  - FENCING: every claim mints a fresh random leaseToken. A worker whose lease
//    already expired and was stolen by another cannot clobber the new owner's
//    result: every terminal transition (complete / retry / dead-letter) and
//    every lease renewal is guarded on (leaseOwner, leaseToken, PROCESSING), so
//    a stale owner's write matches zero rows. A monotonic counter is not needed
//    on top of this: the OUTBOUND effects each row triggers are themselves
//    idempotent (their idempotency keys derive from the delivery id), so the
//    token's job is only to serialize the row's own terminal transition.
//  - RESTART-RESUME: all progress lives in the row. On restart, a row left
//    PROCESSING by a crashed worker has an expired lease and is re-claimed;
//    PENDING/RETRYABLE rows are picked up in order. Nothing is lost.
//  - RETRY: a retryable failure moves the row to RETRYABLE with a jittered
//    exponential backoff in nextAttemptAt; a terminal failure, or one that has
//    exhausted its attempts, is dead-lettered.
//  - IDEMPOTENT REPROCESSING: the delivery id (Shopify's X-Shopify-Webhook-Id
//    or Square's event_id, stored verbatim as WebhookInbox.deliveryId) is the
//    idempotency anchor passed back into the sync engine, exactly as the routes
//    passed it inline, so a re-claim after a crash re-runs the same keyed
//    mutation and dedupes rather than double-applying.
//
// The processing functions this dispatches to fold the per-shop toggle and the
// mapped location pair into getSyncConfig().enabled (see inventory-sync.ts), so
// the worker respects both exactly as the inline path did — it calls the same
// functions and adds no write path of its own.
// -----------------------------------------------------------------------

import type { PrismaClient, WebhookInboxStatus } from "@prisma/client";

import prisma from "../db.server";
import {
  DEFAULT_BACKOFF_BASE_MS as QUEUE_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS as QUEUE_BACKOFF_MAX_MS,
  DEFAULT_CLAIM_BATCH as QUEUE_CLAIM_BATCH,
  DEFAULT_LEASE_MS as QUEUE_LEASE_MS,
  DEFAULT_LEASE_RENEW_INTERVAL_MS as QUEUE_LEASE_RENEW_INTERVAL_MS,
  DEFAULT_MAX_ATTEMPTS as QUEUE_MAX_ATTEMPTS,
  DurableQueueTerminalError,
  PROCESS_OWNER_ID,
  claimQueueRow,
  completeQueueRow,
  computeQueueBackoffMs,
  failQueueRow,
  queueErrorMessage,
  relinquishQueueRow,
  renewQueueLease,
  resolveQueuePolicy,
  runWithLeaseRenewal,
  type DurableQueueDelegate,
  type DurableQueuePolicy,
  type QueueFailureOutcome,
} from "./durable-queue";
import { createLogSink } from "./log-sink";
import {
  OPERATIONAL_METRICS_LOG_TYPE,
  collectOperationalCounters,
  flattenOperationalCounters,
} from "./operational-metrics";
import { SYNC_JOB_DRAIN_INTERVAL_MS, drainDueSyncJobs } from "./sync-jobs";
// Side-effect import: registers the RECONCILE_INVENTORY handler (P2-8.2) in the
// job registry. The drain dispatches by type and a type with no handler in this
// build dead-letters, so the registration has to be reachable from the WORKER's
// module graph — not only from the route that enqueues.
import "./reconcile-job";
import "./catalog-rebuild-job";
// Registers the ROTATE_SQUARE_TOKENS handler (P3-14.2): the token re-encryption
// sweep must be dispatchable from the worker, not only from wherever it is
// enqueued.
import "./square/token-rotation-job";
import "./analytics/ingest-job";
import { filterAutoRefreshEnabledShops } from "./shop-settings";
import {
  applyProductDeleteWebhook,
  applyProductUpdateWebhook,
  type ProductDeleteWebhookPayload,
  type ProductUpdateWebhookPayload,
} from "./shopify/product-webhooks";
import {
  applyShopifyLevelToSquare,
  handleSquareCountEvent,
  type InventoryLevelsUpdatePayload,
} from "./shopify/inventory-sync";
import {
  applyInventoryCounts,
  type InventoryCountPayload,
} from "./square/inventory";
import { drainDueRefreshTriggers, scheduleDeltaRefresh } from "./square/refresh";
import { teardownShop } from "./teardown.server";
import {
  RECONCILIATION_DRAIN_INTERVAL_MS,
  drainDueReconciliations,
} from "./reconciliation-schedule";
import { RETENTION_DRAIN_INTERVAL_MS, drainRetention } from "./retention";
import {
  DEDUP_SWEEP_INTERVAL_MS,
  sweepExpiredDedupState,
} from "./shopify/inventory-sync";
import {
  SYNC_JOB_DRAIN_LOOP,
  markLoopTick,
  registerLoopHeartbeat,
  resetWorkerHeartbeat,
} from "./worker-heartbeat";
import {
  DEFAULT_WORKER_LEADER_LEASE_MS,
  DEFAULT_WORKER_LEADER_RENEW_INTERVAL_MS,
  DEFAULT_WORKER_LEADER_STANDBY_POLL_MS,
  acquireWorkerLeaderLease,
  releaseWorkerLeaderLease,
  renewWorkerLeaderLease,
  type WorkerLeaderLease,
} from "./worker-leader";

// -----------------------------------------------------------------------
// Tunables
// -----------------------------------------------------------------------

// The lease/retry tunables are the SHARED durable-queue defaults (P2-8.1),
// aliased here under this queue's long-standing names so the code below reads
// the same as it always did, while there is exactly one definition. Module
// private: every caller and test now imports these from ./durable-queue.
const DEFAULT_LEASE_MS = QUEUE_LEASE_MS;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = QUEUE_LEASE_RENEW_INTERVAL_MS;
const DEFAULT_MAX_ATTEMPTS = QUEUE_MAX_ATTEMPTS;
const DEFAULT_BACKOFF_BASE_MS = QUEUE_BACKOFF_BASE_MS;
const DEFAULT_BACKOFF_MAX_MS = QUEUE_BACKOFF_MAX_MS;
const DEFAULT_CLAIM_BATCH = QUEUE_CLAIM_BATCH;
/** Idle poll interval when the queue is empty. */
const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** How often the running loop emits a metrics snapshot. */
const DEFAULT_METRICS_INTERVAL_MS = 30_000;
/** How often the durable catalog-refresh trigger drain (P1-2.4) runs on its own
 *  loop. Matches the idle inbox poll, which is how often it used to get a turn
 *  when it still shared the claim loop — same responsiveness, without the claim
 *  loop having to wait for it. */
const DEFAULT_REFRESH_DRAIN_INTERVAL_MS = 1_000;

// -----------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------

/**
 * A failure a retry can never fix — an unroutable provider/topic, or a stored
 * payload that cannot be parsed. The worker dead-letters these immediately
 * instead of burning the attempt budget on them.
 */
export class WebhookInboxTerminalError extends DurableQueueTerminalError {
  constructor(message: string) {
    super(message);
    this.name = "WebhookInboxTerminalError";
  }
}

// -----------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------

/** The subset of a WebhookInbox row the worker reads and leases. */
export interface WebhookInboxRow {
  id: string;
  provider: string;
  deliveryId: string;
  shopOrMerchantId: string;
  topic: string;
  payload: string;
  /** The provider's own timestamp for when the underlying change occurred:
   *  Square's `occurred_at`, or — for the Shopify lifecycle deliveries — the
   *  X-Shopify-Triggered-At the install-generation guard reasons about. Null
   *  when the delivery carried none. */
  sourceOccurredAt: Date | null;
  /** When this app durably ACCEPTED the delivery. Carried on the row because
   *  anything a delivery must be resolved against has to be resolved as of
   *  acceptance, not as of processing — see shopsForMerchant. */
  receivedAt: Date;
  status: WebhookInboxStatus;
  attempts: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
  createdAt: Date;
}

/** A row this worker currently owns: its lease fields are guaranteed non-null. */
export interface LeasedWebhookInboxRow extends WebhookInboxRow {
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: Date;
}

type WorkerLog = (record: Record<string, unknown>) => void;

export interface WebhookInboxWorkerDeps {
  db?: PrismaClient;
  /** Wall clock; injected so tests can pin lease/backoff arithmetic. */
  now?: () => Date;
  /** Stable identity of this worker instance, recorded as leaseOwner. */
  ownerId?: string;
  leaseMs?: number;
  /** How often the held lease is renewed while a row is being processed. */
  leaseRenewIntervalMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  claimBatch?: number;
  /** Jitter source in [0, 1); injected so backoff is deterministic in tests. */
  random?: () => number;
  /** The processing dispatcher; overridable in tests. Defaults to
   *  processWebhookInboxRecord. */
  process?: (record: WebhookInboxRow, deps: WebhookInboxWorkerDeps) => Promise<void>;
  /** Leadership predicate for the production loop. If it flips while a claim
   *  query is pending, the row is returned without entering its handler. */
  shouldContinue?: () => boolean;
  /** Structured log sink; defaults to a JSON line on console. */
  log?: WorkerLog;
}

interface ResolvedDeps {
  db: PrismaClient;
  now: () => Date;
  ownerId: string;
  leaseMs: number;
  leaseRenewIntervalMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  claimBatch: number;
  random: () => number;
  process: (record: WebhookInboxRow, deps: WebhookInboxWorkerDeps) => Promise<void>;
  log: WorkerLog;
}

// `level` is a DEFAULT, not a fixed value: createLogSink spreads the record
// after it, so a call site that knows better overrides it. Every shipped line
// carries one because the catch-all error alert (docs/monitoring.md, L12)
// selects on the field, and a line without it is invisible to that query
// rather than merely uninteresting.
const defaultLog = createLogSink("webhook-worker");

function resolveDeps(deps: WebhookInboxWorkerDeps): ResolvedDeps {
  return {
    db: deps.db ?? prisma,
    now: deps.now ?? (() => new Date()),
    ownerId: deps.ownerId ?? PROCESS_OWNER_ID,
    leaseMs: deps.leaseMs ?? DEFAULT_LEASE_MS,
    leaseRenewIntervalMs:
      deps.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS,
    maxAttempts: deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    backoffBaseMs: deps.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
    backoffMaxMs: deps.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
    claimBatch: deps.claimBatch ?? DEFAULT_CLAIM_BATCH,
    random: deps.random ?? Math.random,
    process: deps.process ?? processWebhookInboxRecord,
    log: deps.log ?? defaultLog,
  };
}

// -----------------------------------------------------------------------
// Lease primitives — the SHARED durable-queue implementation (P2-8.1)
//
// Claiming, fencing, renewal, completion and retry/dead-letter live in
// durable-queue.ts and are used verbatim by the SyncJob queue too. The wrappers
// below keep this module's long-standing signatures (and its deps-injection
// shape) while owning no coordination logic of their own.
// -----------------------------------------------------------------------

/** Adapt the Prisma delegate to the queue-agnostic shape. One cast, here: the
 *  primitives build plain `where`/`data` records, which Prisma's generated
 *  argument types cannot express generically. */
function inboxDelegate(
  db: PrismaClient,
): DurableQueueDelegate<WebhookInboxRow> {
  return db.webhookInbox as unknown as DurableQueueDelegate<WebhookInboxRow>;
}

function queuePolicy(d: ResolvedDeps): DurableQueuePolicy {
  return resolveQueuePolicy({
    now: d.now,
    ownerId: d.ownerId,
    leaseMs: d.leaseMs,
    maxAttempts: d.maxAttempts,
    backoffBaseMs: d.backoffBaseMs,
    backoffMaxMs: d.backoffMaxMs,
    claimBatch: d.claimBatch,
    random: d.random,
  });
}

/**
 * Atomically claim the oldest claimable row, or null if none. A claimable row
 * is PENDING, a RETRYABLE row whose nextAttemptAt is due, or a PROCESSING row
 * whose lease has expired (a crashed/slow worker). Each candidate is claimed by
 * a guarded compare-and-set; on a lost race we move to the next candidate.
 */
export async function claimWebhookInboxRow(
  deps: WebhookInboxWorkerDeps = {},
): Promise<LeasedWebhookInboxRow | null> {
  const d = resolveDeps(deps);
  return claimQueueRow(inboxDelegate(d.db), queuePolicy(d));
}

/**
 * Extend a held lease. Guarded on (leaseOwner, leaseToken, PROCESSING): returns
 * false when this worker no longer owns the row (its lease expired and was
 * stolen), in which case the caller MUST stop touching the row.
 */
export async function renewWebhookInboxLease(
  row: LeasedWebhookInboxRow,
  deps: WebhookInboxWorkerDeps = {},
): Promise<boolean> {
  const d = resolveDeps(deps);
  return renewQueueLease(inboxDelegate(d.db), row, queuePolicy(d));
}

/**
 * Mark a claimed row COMPLETED (terminal success), clearing its lease. Guarded
 * on the fence: returns false if the lease was stolen mid-processing, so a
 * fenced-out worker can never overwrite the new owner's outcome.
 */
export async function completeWebhookInboxRow(
  row: LeasedWebhookInboxRow,
  deps: WebhookInboxWorkerDeps = {},
): Promise<boolean> {
  const d = resolveDeps(deps);
  return completeQueueRow(inboxDelegate(d.db), row);
}

/** Full jitter within an "equal jitter" envelope: half the capped exponential
 *  backoff is fixed and half is randomized, so retries neither thunder together
 *  nor collapse to near-zero. */
export function computeBackoffMs(
  attempts: number,
  deps: WebhookInboxWorkerDeps = {},
): number {
  return computeQueueBackoffMs(attempts, queuePolicy(resolveDeps(deps)));
}

export type FailureOutcome = QueueFailureOutcome;

/**
 * Record a processing failure. A terminal error, or a row that has exhausted
 * its attempt budget, is dead-lettered; anything else becomes RETRYABLE with a
 * jittered backoff. Guarded on the fence — returns "LOST" (writing nothing) if
 * the lease was stolen mid-processing.
 */
export async function finishFailedWebhookInboxRow(
  row: LeasedWebhookInboxRow,
  error: unknown,
  deps: WebhookInboxWorkerDeps = {},
): Promise<FailureOutcome> {
  const d = resolveDeps(deps);
  return failQueueRow(inboxDelegate(d.db), row, error, queuePolicy(d));
}

const errorMessage = queueErrorMessage;

// -----------------------------------------------------------------------
// Dispatch — the SAME processing the routes ran inline
// -----------------------------------------------------------------------

function parsePayload(record: WebhookInboxRow): unknown {
  try {
    return JSON.parse(record.payload);
  } catch {
    // A stored payload that will never parse cannot succeed on any retry.
    throw new WebhookInboxTerminalError(
      `unparseable ${record.provider} ${record.topic} payload for delivery ${record.deliveryId}`,
    );
  }
}

interface SquareInventoryEvent {
  data?: { object?: { inventory_counts?: InventoryCountPayload[] } };
}

/**
 * Route one inbox row to the same processing function the receiving route used
 * to run inline. The delivery id is passed back as the idempotency anchor
 * exactly as the routes passed it, so a re-claim reprocesses idempotently.
 */
export async function processWebhookInboxRecord(
  record: WebhookInboxRow,
  deps: WebhookInboxWorkerDeps = {},
): Promise<void> {
  const d = resolveDeps(deps);

  if (record.provider === "SHOPIFY") {
    // The two DESTRUCTIVE lifecycle topics are handled BEFORE the payload is
    // parsed: teardown reads nothing out of the body (shop, topic and trigger
    // time all arrive in signed headers), and dead-lettering an uninstall over
    // an unparseable payload would strand the shop's wipe — the exact failure
    // mode moving this work off the request path exists to remove.
    //
    // Both timestamps the install-generation guard reasons about are taken from
    // the ROW, never from the wall clock here: `sourceOccurredAt` is the
    // delivery's X-Shopify-Triggered-At, and `receivedAt` is when we durably
    // accepted it. That is what makes deferred execution decide exactly as the
    // old inline handler would have — see TeardownTrigger.receivedAt.
    //
    // Note that a successful teardown DELETES this very inbox row (it wipes the
    // shop's WebhookInbox rows, which hold raw Shopify payloads the privacy
    // statement promises are gone). runWebhookInboxWorkerOnce recognizes that
    // case and treats it as completion rather than a stolen lease.
    if (record.topic === "APP_UNINSTALLED" || record.topic === "SHOP_REDACT") {
      await teardownShop(record.shopOrMerchantId, {
        reason: record.topic === "APP_UNINSTALLED" ? "uninstall" : "redact",
        triggeredAt: record.sourceOccurredAt,
        receivedAt: record.receivedAt,
      });
      return;
    }

    const payload = parsePayload(record);
    // The routes store `topic` exactly as `authenticate.webhook` returns it, and
    // the Shopify library already normalizes it via `topicForStorage`
    // (`topic.toUpperCase().replace(/\/|\./g, "_")`) — so an inbox row carries
    // e.g. `PRODUCTS_UPDATE`, never `products/update`. Match that stored form.
    switch (record.topic) {
      // Both of these pass "worker" EXPLICITLY rather than leaning on the
      // default. This is the path that must genuinely outlive an index flip:
      // nothing is waiting on an HTTP response, the delivery is already durable,
      // and giving up here burns a bounded inbox attempt and can dead-letter the
      // delivery outright, leaving the index stale or resurrecting a deleted
      // product. Saying so at the call site is what keeps a future edit from
      // "simplifying" both callers onto the short inline budget.
      case "PRODUCTS_UPDATE":
        await applyProductUpdateWebhook(
          record.shopOrMerchantId,
          payload as ProductUpdateWebhookPayload,
          "worker",
        );
        return;
      case "PRODUCTS_DELETE":
        await applyProductDeleteWebhook(
          record.shopOrMerchantId,
          payload as ProductDeleteWebhookPayload,
          "worker",
        );
        return;
      case "INVENTORY_LEVELS_UPDATE":
        await applyShopifyLevelToSquare(
          record.shopOrMerchantId,
          record.deliveryId,
          payload as InventoryLevelsUpdatePayload,
          record.receivedAt,
        );
        return;
      default:
        // Unlike Square's (see below), Shopify's subscription list is declared
        // IN this repo (shopify.app.toml + the webhook routes), so a topic that
        // reaches the inbox without a handler here is a real deployment
        // mismatch: dead-letter it so it surfaces for investigation.
        throw new WebhookInboxTerminalError(
          `unhandled Shopify topic ${record.topic}`,
        );
    }
  }

  if (record.provider === "SQUARE") {
    const merchantId = record.shopOrMerchantId;
    const shops = await shopsForMerchant(merchantId, record.receivedAt, d.db);
    if (shops.length === 0) {
      // Either the merchant disconnected but its subscription still delivers,
      // or every shop now holding this merchant connected it AFTER we accepted
      // this delivery (see shopsForMerchant). Nothing to fan out to; the
      // delivery is recorded — treat as done.
      return;
    }

    switch (record.topic) {
      case "catalog.version.updated": {
        const refreshableShops = await filterAutoRefreshEnabledShops(shops);
        // Record a durable, coalescing refresh trigger per shop (P1-2.4). Awaited
        // so the trigger is persisted before this inbox row is marked COMPLETED —
        // the durable hand-off that replaced the old in-memory debounce timer.
        for (const shop of refreshableShops) await scheduleDeltaRefresh(shop);
        return;
      }
      case "inventory.count.updated": {
        const event = parsePayload(record) as SquareInventoryEvent;
        const counts = event.data?.object?.inventory_counts ?? [];
        const refreshableShops = new Set(
          await filterAutoRefreshEnabledShops(shops),
        );
        // Mirror the route's two consumers, gated identically: the catalog
        // cache refresh only for auto-refresh shops, but the inventory sync
        // for every shop. The delivery id anchors the sync idempotency keys.
        for (const shop of shops) {
          if (refreshableShops.has(shop)) {
            await applyInventoryCounts(shop, counts);
          }
          await handleSquareCountEvent(shop, record.deliveryId, counts);
        }
        return;
      }
      default:
        // NOT a dead-letter. Square's subscription list lives in the Square
        // dashboard, not in this repo, so a topic this build has no handler for
        // can arrive legitimately — an operator subscribing to a new event, or a
        // type Square adds later. The route enqueues every signature-verified
        // delivery (P1-2.2 persist-before-acknowledge), so dead-lettering the
        // remainder would bury genuine dead-letters — the metric that is
        // supposed to mean "investigate" — under routine noise. Record that the
        // delivery was ignored and COMPLETE the row as an explicit no-op.
        d.log({
          event: "square-topic-ignored",
          topic: record.topic,
          deliveryId: record.deliveryId,
        });
        return;
    }
  }

  throw new WebhookInboxTerminalError(`unknown provider ${record.provider}`);
}

// Square identifies the seller, never the Shopify shop; one merchant can
// authorize the app on several shops (each with its own cache/watermark), so
// this fans out to all of them.
//
// Scoped to connections that existed WHEN THE DELIVERY WAS ACCEPTED, not merely
// to whoever holds the merchant now. The route defers all fan-out to this
// worker, so the resolution happens at claim time — normally a poll interval
// later, but a retry backoff or a restart can stretch that to minutes, and a
// shop can join the merchant in between. Such a shop just ran its connect-time
// full refresh, which read Square's CURRENT state; replaying a queued event
// onto it would write the older truth back over the newer one. The cache write
// now carries its own event-time guard (applyInventoryCounts compares Square's
// per-location calculated_at against the stored watermark, P2-6.1/P2-6.4), but
// this connectedAt scoping is still the primary defence: the Shopify-facing
// sync compares against a watermark that the reconnect's own import/reconcile
// just seeded from the fresh counts, so a stale value would otherwise pass the
// echo skip AND the CAS.
//
// connectedAt is the connection GENERATION (schema.prisma): a fresh row on
// first connect or on reconnect-after-disconnect, and re-stamped by
// wipeSquareCache when a shop re-authorizes as a different merchant. Ordinary
// token rotation does not move it.
//
// This only ever NARROWS the recipient set — a shop must still hold this
// merchant connected right now to receive anything, so the tenant scoping the
// merchantId filter provides is untouched.
async function shopsForMerchant(
  merchantId: string,
  acceptedAt: Date,
  db: PrismaClient,
): Promise<string[]> {
  const connections = await db.squareConnection.findMany({
    where: { merchantId, connectedAt: { lte: acceptedAt } },
    select: { shop: true },
  });
  return connections.map((connection) => connection.shop);
}

// -----------------------------------------------------------------------
// Metrics
// -----------------------------------------------------------------------

export interface WebhookInboxMetrics {
  /** Rows claimable right now: PENDING plus RETRYABLE whose backoff has
   *  elapsed. */
  queueDepth: number;
  pending: number;
  retryableDue: number;
  retryableScheduled: number;
  processing: number;
  deadLetter: number;
  /** Age, in ms, of the oldest claimable row; 0 when the queue is empty. */
  oldestPendingAgeMs: number;
}

/** Snapshot the inbox for the metrics/alerts surface (oldest pending age, queue
 *  depth, dead-letter count). Read-only counts + one findFirst. */
export async function collectWebhookInboxMetrics(
  deps: WebhookInboxWorkerDeps = {},
): Promise<WebhookInboxMetrics> {
  const d = resolveDeps(deps);
  const now = d.now();

  const [pending, retryableDue, retryableScheduled, processing, deadLetter, oldest] =
    await Promise.all([
      d.db.webhookInbox.count({ where: { status: "PENDING" } }),
      d.db.webhookInbox.count({
        where: { status: "RETRYABLE", nextAttemptAt: { lte: now } },
      }),
      d.db.webhookInbox.count({
        where: { status: "RETRYABLE", nextAttemptAt: { gt: now } },
      }),
      d.db.webhookInbox.count({ where: { status: "PROCESSING" } }),
      d.db.webhookInbox.count({ where: { status: "DEAD_LETTER" } }),
      d.db.webhookInbox.findFirst({
        where: {
          OR: [
            { status: "PENDING" },
            { status: "RETRYABLE", nextAttemptAt: { lte: now } },
          ],
        },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
    ]);

  const oldestPendingAgeMs = oldest
    ? Math.max(0, now.getTime() - oldest.createdAt.getTime())
    : 0;

  return {
    queueDepth: pending + retryableDue,
    pending,
    retryableDue,
    retryableScheduled,
    processing,
    deadLetter,
    oldestPendingAgeMs,
  };
}

// -----------------------------------------------------------------------
// Liveness heartbeat (to-do.md P2-11.4)
//
// The registry itself lives in ./worker-heartbeat, which this module owns the
// lifecycle of but does not have to contain: a long-running JOB has to stamp
// progress on the loop running it, and job handler modules are imported BY this
// one for their registration side effect, so the dependency has to point the
// other way. The health surface is re-exported here so /readyz and the worker's
// own tests keep importing the worker's health from the worker. Only the names
// that actually have an outside importer are re-exported: the loop ids and the
// progress stamper are imported straight from ./worker-heartbeat by their
// callers, so re-exporting them here only widened this module's contract.
// -----------------------------------------------------------------------

export {
  WORKER_MAX_IN_FLIGHT_MS,
  WORKER_STALE_INTERVAL_MULTIPLIER,
  getWorkerHealth,
  resetWorkerHealthForTests,
  type WorkerHealth,
} from "./worker-heartbeat";

// -----------------------------------------------------------------------
// Single step + run loop
// -----------------------------------------------------------------------

type WorkerStepStatus =
  | "IDLE"
  | "COMPLETED"
  | "RETRYABLE"
  | "DEAD_LETTER"
  | "LOST";

export interface WorkerStepResult {
  status: WorkerStepStatus;
  record?: LeasedWebhookInboxRow;
  error?: unknown;
}

/**
 * Run a row's processing while keeping its lease alive. A row whose processing
 * outlives DEFAULT_LEASE_MS (e.g. a Square fan-out across several shops) would
 * otherwise become stealable mid-flight; a background timer renews the lease
 * every leaseRenewIntervalMs. If a renewal is fenced out — the lease already
 * expired and another worker stole the row — renewal returns false, we stop
 * renewing and report leaseLost so the caller skips its own terminal transition
 * (P1-2.3 lease-renewal requirement). Renewal errors are logged but non-fatal:
 * every terminal write is independently fenced, so a transient renewal DB error
 * must not itself fail the row.
 */
function processWithLeaseRenewal(
  claimed: LeasedWebhookInboxRow,
  d: ResolvedDeps,
  deps: WebhookInboxWorkerDeps,
): Promise<{ leaseLost: boolean }> {
  return runWithLeaseRenewal(
    inboxDelegate(d.db),
    claimed,
    queuePolicy(d),
    d.leaseRenewIntervalMs,
    () => d.process(claimed, deps),
    d.log,
  );
}

/**
 * Claim and process at most one row. Returns IDLE when nothing was claimable.
 * On a processing error the row is retried or dead-lettered; on success it is
 * COMPLETED. Never throws for a processing failure (it is recorded on the row);
 * a DB failure in the lease machinery itself still propagates.
 */
export async function runWebhookInboxWorkerOnce(
  deps: WebhookInboxWorkerDeps = {},
): Promise<WorkerStepResult> {
  const d = resolveDeps(deps);
  const claimed = await claimWebhookInboxRow(deps);
  if (!claimed) return { status: "IDLE" };
  if (deps.shouldContinue && !deps.shouldContinue()) {
    const returned = await relinquishQueueRow(inboxDelegate(d.db), claimed);
    d.log({
      event: returned ? "row-relinquished" : "row-relinquish-fenced",
      provider: claimed.provider,
      topic: claimed.topic,
      deliveryId: claimed.deliveryId,
    });
    return { status: returned ? "IDLE" : "LOST", record: claimed };
  }

  let leaseLost = false;
  try {
    ({ leaseLost } = await processWithLeaseRenewal(claimed, d, deps));
  } catch (error) {
    const outcome = await finishFailedWebhookInboxRow(claimed, error, deps);
    d.log({
      event: "row-failed",
      outcome,
      provider: claimed.provider,
      topic: claimed.topic,
      deliveryId: claimed.deliveryId,
      attempts: claimed.attempts,
      message: errorMessage(error),
    });
    return { status: outcome === "DEAD_LETTER" ? "DEAD_LETTER" : outcome, record: claimed, error };
  }

  if (leaseLost) {
    // A renewal was fenced out mid-processing: the lease expired and another
    // worker stole the row. Skip our own terminal transition — the new owner
    // reprocesses idempotently and owns the outcome.
    d.log({
      event: "row-lease-lost",
      provider: claimed.provider,
      topic: claimed.topic,
      deliveryId: claimed.deliveryId,
    });
    return { status: "LOST", record: claimed };
  }

  const done = await completeWebhookInboxRow(claimed, deps);
  if (!done) {
    // The completion is fenced on (id, leaseOwner, leaseToken, PROCESSING), so
    // "matched no row" has two very different causes and only one of them is a
    // problem:
    //
    //   * the row is gone entirely — a lifecycle teardown wipes the shop's
    //     WebhookInbox rows, including the app/uninstalled or shop/redact
    //     delivery that triggered it. The work SUCCEEDED and nothing can
    //     reprocess a row that no longer exists; reporting a lost lease here
    //     would put a routine, correct uninstall into the alerting path that
    //     means "a worker was fenced out mid-flight".
    //   * the row is still there under someone else's lease — a genuinely
    //     stolen lease, which the new owner now owns.
    //
    // One extra read, only on this already-rare path, tells them apart.
    const stillPresent = await d.db.webhookInbox.findUnique({
      where: { id: claimed.id },
      select: { id: true },
    });
    if (!stillPresent) {
      d.log({
        event: "row-consumed-by-processing",
        provider: claimed.provider,
        topic: claimed.topic,
        deliveryId: claimed.deliveryId,
        attempts: claimed.attempts,
      });
      return { status: "COMPLETED", record: claimed };
    }
    d.log({
      event: "row-lease-lost",
      provider: claimed.provider,
      topic: claimed.topic,
      deliveryId: claimed.deliveryId,
    });
    return { status: "LOST", record: claimed };
  }
  d.log({
    event: "row-completed",
    provider: claimed.provider,
    topic: claimed.topic,
    deliveryId: claimed.deliveryId,
    attempts: claimed.attempts,
  });
  return { status: "COMPLETED", record: claimed };
}

export interface WebhookInboxWorkerHandle {
  /** Signal every loop to stop and resolve once their in-flight work settles. */
  stop: () => Promise<void>;
  /** Resolves when all loops have fully exited. */
  done: Promise<void>;
}

export interface RunLoopOptions extends WebhookInboxWorkerDeps {
  pollIntervalMs?: number;
  metricsIntervalMs?: number;
  /** Injected sleep (fake in tests) — resolves after ms or when signalled. */
  sleep?: (ms: number) => Promise<void>;
  /** Durable Square catalog-refresh trigger drain (P1-2.4); runs on its OWN
   *  timer loop, never inside the claim loop — see the note on
   *  startWebhookInboxWorker. Overridable/no-op in tests. */
  drainRefreshTriggers?: () => Promise<unknown>;
  /** How often the refresh-trigger drain loop runs; defaults to
   *  DEFAULT_REFRESH_DRAIN_INTERVAL_MS. */
  refreshDrainIntervalMs?: number;
  /** Durable periodic-reconciliation drain (P1-2.5); runs on its OWN timer loop
   *  so a due catalog+inventory drift check fires without a load-bearing
   *  setInterval and without blocking the claim loop. Overridable/no-op in
   *  tests. */
  drainReconciliations?: () => Promise<unknown>;
  /** How often the reconciliation drain loop runs; defaults to
   *  RECONCILIATION_DRAIN_INTERVAL_MS. */
  reconciliationDrainIntervalMs?: number;
  /** Durable background-job drain (P2-8.1); runs on its OWN timer loop for the
   *  same reason the others do — a reconcile or catalog rebuild runs for
   *  minutes and must never hold up inbox claiming. Overridable/no-op in
   *  tests. */
  drainSyncJobs?: () => Promise<unknown>;
  /** How often the durable-job drain loop runs; defaults to
   *  SYNC_JOB_DRAIN_INTERVAL_MS. */
  syncJobDrainIntervalMs?: number;
  /** Durable retention sweep (P3-13.1); runs on its OWN timer loop for the same
   *  reason the others do — a sweep rolls up + prunes across every shop in
   *  bounded batches and must never hold up inbox claiming. Overridable/no-op in
   *  tests. */
  drainRetention?: () => Promise<unknown>;
  /** How often the retention drain loop runs; defaults to
   *  RETENTION_DRAIN_INTERVAL_MS. */
  retentionDrainIntervalMs?: number;
  /** Bounded sweep of the process-local dedup / timer maps (P3-13.2); runs on
   *  its OWN timer loop. Cheap and in-memory, but kept off the claim loop for
   *  the same isolation reason as the others. Overridable/no-op in tests. */
  drainDedupSweep?: () => Promise<unknown>;
  /** How often the dedup sweep loop runs; defaults to
   *  DEDUP_SWEEP_INTERVAL_MS. */
  dedupSweepIntervalMs?: number;

  /** Production defaults to a durable cross-process leader election. Tests may
   *  disable it to exercise the six inner loops directly. */
  leaderElection?: boolean;
  leaderLeaseMs?: number;
  leaderRenewIntervalMs?: number;
  leaderStandbyPollMs?: number;
  /** Separate sleep seam for election/renewal timing. */
  leaderSleep?: (ms: number) => Promise<void>;
  /** Monotonic clock seam for converting PostgreSQL's returned remaining lease
   *  duration into a host-clock-independent deadline. */
  leaderMonotonicNow?: () => number;
  /** Internal coordinator predicate captured by the inner loops. It includes
   *  the monotonic lease deadline, so a process resuming after a long pause
   *  cannot start work before the deadline timer callback gets a turn. */
  leaderStillValid?: () => boolean;
  acquireLeaderLease?: (
    db: PrismaClient,
    ownerId: string,
    leaseMs: number,
  ) => Promise<WorkerLeaderLease | null>;
  renewLeaderLease?: (
    db: PrismaClient,
    lease: WorkerLeaderLease,
    leaseMs: number,
  ) => Promise<WorkerLeaderLease | null>;
  releaseLeaderLease?: (
    db: PrismaClient,
    lease: WorkerLeaderLease,
  ) => Promise<boolean>;
}

/**
 * Start the in-process worker. Six INDEPENDENT loops share one stop signal:
 *
 *  1. the inbox claim loop — drains claimable rows back-to-back; when the queue
 *     empties it sleeps pollIntervalMs and re-checks. Emits a metrics snapshot
 *     every metricsIntervalMs.
 *  2. the durable catalog-refresh trigger drain (P1-2.4), every
 *     refreshDrainIntervalMs.
 *  3. the durable periodic-reconciliation drain (P1-2.5), every
 *     reconciliationDrainIntervalMs.
 *  4. the durable background-job drain (P2-8.1), every syncJobDrainIntervalMs.
 *  5. the durable retention sweep (P3-13.1), every retentionDrainIntervalMs.
 *  6. the process-local dedup-map sweep (P3-13.2), every dedupSweepIntervalMs —
 *     bounds the in-memory recent-push / preview-token retention. In-memory
 *     only (single-process), but isolated onto its own loop like the rest.
 *
 * The drains are deliberately NOT awaited inside the claim loop. Both can run
 * long — a refresh trigger for a shop with no baseline escalates to a full
 * catalog refresh (minutes), and a reconciliation pass walks up to
 * RECONCILIATION_CLAIM_BATCH shops' drift detection sequentially — and while
 * either was in flight the claim loop held still, so inventory deliveries sat
 * PENDING and stock did not sync for the whole duration. Nothing was lost, but
 * the stall was unbounded; separate loops bound it to a row's own processing.
 *
 * Running them concurrently is safe because all coordination stays in the
 * DATABASE, not in this process: refresh triggers are claimed by a guarded
 * runAfter compare-and-set and each delta still takes the per-shop RefreshLock;
 * reconciliation ticks are claimed by the same guarded compare-and-set; inbox
 * rows and durable jobs are claimed by a fenced lease (the SAME primitives —
 * durable-queue.ts). None of the durable loops shares mutable in-process state
 * with the others; the dedup sweep only removes already-expired in-memory
 * entries a lazy read would have dropped anyway, so it never races a live one.
 *
 * These loops run only inside the current durable leader — see the file header.
 * DB-backed queue claims do not make downstream sync effects active-active safe.
 */
function startLeaderWorkerLoops(
  options: RunLoopOptions = {},
): WebhookInboxWorkerHandle {
  const d = resolveDeps(options);
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const metricsIntervalMs =
    options.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS;
  const baseSleep = options.sleep ?? defaultSleep;
  let stopped = false;
  const shouldContinue = (): boolean =>
    !stopped && (options.leaderStillValid?.() ?? true);
  const sleepWaiters = new Set<() => void>();
  const sleep = async (ms: number): Promise<void> => {
    let interrupt!: () => void;
    const stopSignal = new Promise<void>((resolve) => {
      interrupt = resolve;
      sleepWaiters.add(resolve);
    });
    try {
      await Promise.race([baseSleep(ms), stopSignal]);
    } finally {
      sleepWaiters.delete(interrupt);
    }
  };
  const drainRefreshTriggers =
    options.drainRefreshTriggers ??
    (() => drainDueRefreshTriggers({ shouldContinue }));
  const drainReconciliations =
    options.drainReconciliations ??
    (() => drainDueReconciliations({ shouldContinue }));
  const reconciliationDrainIntervalMs =
    options.reconciliationDrainIntervalMs ?? RECONCILIATION_DRAIN_INTERVAL_MS;
  const refreshDrainIntervalMs =
    options.refreshDrainIntervalMs ?? DEFAULT_REFRESH_DRAIN_INTERVAL_MS;
  const drainSyncJobs =
    options.drainSyncJobs ?? (() => drainDueSyncJobs({ shouldContinue }));
  const syncJobDrainIntervalMs =
    options.syncJobDrainIntervalMs ?? SYNC_JOB_DRAIN_INTERVAL_MS;
  const drainRetentionSweep =
    options.drainRetention ?? (() => drainRetention());
  const retentionDrainIntervalMs =
    options.retentionDrainIntervalMs ?? RETENTION_DRAIN_INTERVAL_MS;
  const drainDedupSweep =
    options.drainDedupSweep ??
    (async () => {
      const result = sweepExpiredDedupState();
      if (
        result.recentPushesSwept > 0 ||
        result.syncConfigsSwept > 0 ||
        result.previewTokensSwept > 0
      ) {
        d.log({ event: "dedup-swept", ...result });
      }
    });
  const dedupSweepIntervalMs =
    options.dedupSweepIntervalMs ?? DEDUP_SWEEP_INTERVAL_MS;

  const counters = {
    processed: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    lost: 0,
  };

  const startedAt = d.now();
  // Publish the heartbeat before any loop runs, so a probe that lands between
  // start and the first tick sees "started, idle for 0ms" rather than "never
  // started". Every loop is registered up front for the same reason.
  resetWorkerHeartbeat(startedAt.getTime());
  registerLoopHeartbeat("claim", pollIntervalMs, startedAt.getTime());
  for (const [name, intervalMs] of [
    ["refresh-drain", refreshDrainIntervalMs],
    ["reconciliation-drain", reconciliationDrainIntervalMs],
    [SYNC_JOB_DRAIN_LOOP, syncJobDrainIntervalMs],
    ["retention-drain", retentionDrainIntervalMs],
    ["dedup-sweep", dedupSweepIntervalMs],
  ] as const) {
    registerLoopHeartbeat(name, intervalMs, startedAt.getTime());
  }
  d.log({ event: "started", ownerId: d.ownerId, startedAt: startedAt.toISOString() });

  let lastMetricsAt = 0;

  const emitMetrics = async () => {
    try {
      const metrics = await collectWebhookInboxMetrics(options);
      d.log({
        event: "metrics",
        ownerId: d.ownerId,
        alive: true,
        uptimeMs: d.now().getTime() - startedAt.getTime(),
        ...metrics,
        ...counters,
      });
    } catch (error) {
      d.log({ event: "metrics-error", message: errorMessage(error) });
    }

    // A SECOND, separate line for the operational counters (to-do.md section
    // 5). Not merged into the one above: `pending`, `deadLetter` and
    // `oldestPendingAgeMs` already mean "webhook inbox" there, and a log alert
    // that matched the wrong one of the two meanings would be worse than no
    // alert. The `type` override rides the spread in defaultLog, so this line
    // carries `quadru-metrics` while every other worker line stays
    // `webhook-worker` — that tag IS the alert query in docs/monitoring.md.
    try {
      // Not `counters`: that name belongs to the worker's own lifetime tallies,
      // spread onto the line fourteen lines above this one.
      const operationalCounters = await collectOperationalCounters({
        db: options.db,
      });
      d.log({
        type: OPERATIONAL_METRICS_LOG_TYPE,
        event: "operational-metrics",
        level: "info",
        ...flattenOperationalCounters(operationalCounters),
      });
    } catch (error) {
      // collectOperationalCounters is documented never to throw; this exists so
      // that if it ever does, the metrics loop still ticks. A stalled loop
      // turns /readyz red, and taking the app out of rotation over a counter is
      // exactly what to-do.md's "Add external monitoring and alerts" item says
      // must not happen.
      d.log({
        event: "operational-metrics-error",
        level: "error",
        message: errorMessage(error),
      });
    }
  };

  const loop = async (): Promise<void> => {
    while (shouldContinue()) {
      const nowMs = d.now().getTime();
      markLoopTick("claim", nowMs, true);

      // Set when this pass has nothing to do (or could not find out), which is
      // the only case that backs off. The back-off itself is deliberately
      // OUTSIDE the try below: parked in sleep is idle, not in flight, and the
      // heartbeat has to say so or a sleeping loop would look like a working one.
      let backOff = false;

      try {
        if (nowMs - lastMetricsAt >= metricsIntervalMs) {
          lastMetricsAt = nowMs;
          await emitMetrics();
        }

        let step: WorkerStepResult | null = null;
        try {
          step = await runWebhookInboxWorkerOnce({
            ...options,
            shouldContinue,
          });
        } catch (error) {
          // A DB failure in the lease machinery itself — back off and retry the
          // whole poll rather than crashing the loop.
          d.log({ event: "claim-error", message: errorMessage(error) });
          backOff = true;
        }

        if (step === null) {
          // The claim itself failed; already logged and backing off.
        } else if (step.status === "IDLE") {
          backOff = true;
        } else {
          counters.processed += 1;
          if (step.status === "COMPLETED") counters.completed += 1;
          else if (step.status === "RETRYABLE") counters.retried += 1;
          else if (step.status === "DEAD_LETTER") counters.deadLettered += 1;
          else if (step.status === "LOST") counters.lost += 1;
          // A processed row means the queue may have more, so no back-off:
          // loop again immediately.
        }
      } finally {
        // Same reason as drainLoop's finally: a throw that escapes this body
        // (the log sink inside the catch above, emitMetrics' own log sink) kills
        // the loop, and a dead loop still marked in flight would suppress its
        // own staleness. Clearing here puts it back on the idle budget.
        markLoopTick("claim", d.now().getTime(), false);
      }

      if (!shouldContinue()) break;
      if (backOff) await sleep(pollIntervalMs);
    }
    d.log({ event: "stopped", ownerId: d.ownerId, ...counters });
  };

  /**
   * A drain on its OWN timer, independent of the claim loop. Runs the pass, then
   * sleeps its interval — so a pass that takes longer than the interval simply
   * delays the NEXT pass instead of overlapping itself, and never delays a
   * single inbox claim. Errors are logged and swallowed: a DB failure in a drain
   * must not kill its loop (or, now, any other loop).
   */
  const drainLoop = (
    name: string,
    drain: () => Promise<unknown>,
    intervalMs: number,
  ): (() => Promise<void>) => {
    return async () => {
      while (shouldContinue()) {
        markLoopTick(name, d.now().getTime(), true);
        try {
          await drain();
        } catch (error) {
          d.log({ event: `${name}-error`, message: errorMessage(error) });
        } finally {
          // Stamped again on the way out: the pass may have run for minutes, and
          // the heartbeat has to record when the loop last made progress, not
          // when it last started work.
          //
          // `finally`, not a statement after the catch, because the log sink in
          // that catch can itself throw (the comment above supervise() names it
          // as a real crash source). Escaping the loop with inFlight still set
          // would leave a DEAD loop suppressing its own staleness until the
          // in-flight ceiling expires. Clearing it here means a crashed loop is
          // reported stale on the ordinary idle budget instead.
          markLoopTick(name, d.now().getTime(), false);
        }
        if (!shouldContinue()) break;
        await sleep(intervalMs);
      }
    };
  };

  // Each loop is supervised independently: an unexpected throw (the injected
  // sleep, the log sink) takes down only that loop and is reported, instead of
  // becoming an unhandled rejection on the discarded handle.
  const supervise = (name: string, run: () => Promise<void>): Promise<void> =>
    run().catch((error) => {
      d.log({ event: "loop-crashed", loop: name, message: errorMessage(error) });
    });

  // All loops start immediately: the first pass of each drain runs at boot so a
  // due trigger/tick/job isn't held back for a full interval after a restart —
  // which is also how a job left PROCESSING by a crashed process gets re-claimed
  // (its lease is expired) as soon as the new process is up.
  const done = Promise.all([
    supervise("claim", loop),
    supervise(
      "refresh-drain",
      drainLoop("refresh-drain", drainRefreshTriggers, refreshDrainIntervalMs),
    ),
    supervise(
      "reconciliation-drain",
      drainLoop(
        "reconciliation-drain",
        drainReconciliations,
        reconciliationDrainIntervalMs,
      ),
    ),
    // The durable-job drain has bounded cross-shop concurrency. Its sequential
    // claim step excludes every shop already active in this pass, so a slow
    // catalog rebuild does not block another merchant while same-shop jobs
    // remain serialized.
    supervise(
      SYNC_JOB_DRAIN_LOOP,
      drainLoop(SYNC_JOB_DRAIN_LOOP, drainSyncJobs, syncJobDrainIntervalMs),
    ),
    supervise(
      "retention-drain",
      drainLoop("retention-drain", drainRetentionSweep, retentionDrainIntervalMs),
    ),
    supervise(
      "dedup-sweep",
      drainLoop("dedup-sweep", drainDedupSweep, dedupSweepIntervalMs),
    ),
  ]).then(() => undefined);

  return {
    stop: async () => {
      stopped = true;
      for (const wake of sleepWaiters) wake();
      sleepWaiters.clear();
      await done;
    },
    done,
  };
}

const LEADER_ELECTION_LOOP = "leader-election";
const LEADER_RENEWAL_LOOP = "leader-lease-renewal";

function conservativeLeaseDeadline(
  monotonicNowMs: number,
  lease: WorkerLeaderLease,
  requestElapsedMs: number,
): number {
  const databaseRemainingMs = Number(lease.remainingLeaseMs);
  if (!Number.isFinite(databaseRemainingMs) || databaseRemainingMs <= 0) {
    return monotonicNowMs;
  }
  // PostgreSQL measures the TTL just before returning the row. Subtracting the
  // entire request round trip overestimates response transit / pool delay, so
  // the local monotonic timer may expire early but can never outlive the DB row
  // because of an app-host wall-clock skew.
  const conservativeRemainingMs = Math.max(
    0,
    databaseRemainingMs - Math.max(0, requestElapsedMs),
  );
  return monotonicNowMs + conservativeRemainingMs;
}

function startWorkerLeaderCoordinator(
  options: RunLoopOptions,
): WebhookInboxWorkerHandle {
  const d = resolveDeps(options);
  const leaseMs =
    options.leaderLeaseMs ?? DEFAULT_WORKER_LEADER_LEASE_MS;
  const renewIntervalMs =
    options.leaderRenewIntervalMs ?? DEFAULT_WORKER_LEADER_RENEW_INTERVAL_MS;
  const standbyPollMs =
    options.leaderStandbyPollMs ?? DEFAULT_WORKER_LEADER_STANDBY_POLL_MS;
  const leaderSleep = options.leaderSleep ?? defaultSleep;
  const monotonicNow =
    options.leaderMonotonicNow ?? (() => globalThis.performance.now());
  const acquire = options.acquireLeaderLease ?? acquireWorkerLeaderLease;
  const renew = options.renewLeaderLease ?? renewWorkerLeaderLease;
  const release = options.releaseLeaderLease ?? releaseWorkerLeaderLease;

  let stopped = false;
  let activeLoops: WebhookInboxWorkerHandle | null = null;
  let heldLease: WorkerLeaderLease | null = null;
  let stopCoordinator!: () => void;
  const stopSignal = new Promise<void>((resolve) => {
    stopCoordinator = resolve;
  });

  const wait = async (ms: number): Promise<void> => {
    if (stopped) return;
    await Promise.race([leaderSleep(ms), stopSignal]);
  };

  const registerElectionHeartbeat = (): void => {
    const nowMs = d.now().getTime();
    resetWorkerHeartbeat(nowMs);
    registerLoopHeartbeat(LEADER_ELECTION_LOOP, standbyPollMs, nowMs);
  };

  const releaseHeldLease = async (): Promise<void> => {
    const lease = heldLease;
    heldLease = null;
    if (!lease) return;
    try {
      const released = await release(d.db, lease);
      d.log({
        event: released ? "leader-released" : "leader-release-fenced",
        ownerId: d.ownerId,
        fencingToken: lease.fencingToken.toString(),
      });
    } catch (error) {
      d.log({
        event: "leader-release-error",
        ownerId: d.ownerId,
        message: errorMessage(error),
      });
    }
  };

  const stopActiveLoops = async (): Promise<void> => {
    const loops = activeLoops;
    activeLoops = null;
    if (!loops) return;
    // stop() flips the loop-local gate synchronously before its first await.
    // Production drains also receive that gate directly and consult the
    // monotonic leaderStillValid predicate before every new claim/item, so this
    // wait settles only work that had already entered while the lease was live.
    await loops.stop();
  };

  const coordinate = async (): Promise<void> => {
    registerElectionHeartbeat();
    let standbyLogged = false;

    try {
      while (!stopped) {
        markLoopTick(LEADER_ELECTION_LOOP, d.now().getTime(), true);
        const acquireStartedAt = monotonicNow();
        try {
          heldLease = await acquire(d.db, d.ownerId, leaseMs);
        } catch (error) {
          heldLease = null;
          d.log({
            event: "leader-acquire-error",
            ownerId: d.ownerId,
            message: errorMessage(error),
          });
        } finally {
          markLoopTick(LEADER_ELECTION_LOOP, d.now().getTime(), false);
        }
        const acquiredAt = monotonicNow();

        if (stopped) break;
        if (!heldLease) {
          if (!standbyLogged) {
            standbyLogged = true;
            d.log({ event: "leader-standby", ownerId: d.ownerId });
          }
          await wait(standbyPollMs);
          continue;
        }

        let currentDeadlineAt = conservativeLeaseDeadline(
          acquiredAt,
          heldLease,
          acquiredAt - acquireStartedAt,
        );
        standbyLogged = false;
        d.log({
          event: "leader-acquired",
          ownerId: d.ownerId,
          fencingToken: heldLease.fencingToken.toString(),
          leaseExpiresAt: heldLease.leaseExpiresAt.toISOString(),
          remainingLeaseMs: Math.max(0, currentDeadlineAt - acquiredAt),
        });

        if (currentDeadlineAt <= monotonicNow()) {
          d.log({
            event: "leader-renew-deadline",
            ownerId: d.ownerId,
            fencingToken: heldLease.fencingToken.toString(),
            leaseExpiresAt: heldLease.leaseExpiresAt.toISOString(),
          });
          await releaseHeldLease();
          registerElectionHeartbeat();
          continue;
        }

        activeLoops = startLeaderWorkerLoops({
          ...options,
          leaderElection: false,
          leaderStillValid: () => monotonicNow() < currentDeadlineAt,
        });
        registerLoopHeartbeat(
          LEADER_RENEWAL_LOOP,
          renewIntervalMs,
          d.now().getTime(),
        );

        let currentLease = heldLease;
        let ownsLease = true;
        while (!stopped && ownsLease) {
          const remainingBeforeWait = currentDeadlineAt - monotonicNow();
          if (remainingBeforeWait <= 0) {
            ownsLease = false;
            d.log({
              event: "leader-renew-deadline",
              ownerId: d.ownerId,
              fencingToken: currentLease.fencingToken.toString(),
              leaseExpiresAt: currentLease.leaseExpiresAt.toISOString(),
            });
            break;
          }

          await wait(Math.min(renewIntervalMs, remainingBeforeWait));
          if (stopped) break;

          markLoopTick(LEADER_RENEWAL_LOOP, d.now().getTime(), true);
          try {
            const renewStartedAt = monotonicNow();
            const remainingMs = currentDeadlineAt - renewStartedAt;
            if (remainingMs <= 0) {
              ownsLease = false;
              d.log({
                event: "leader-renew-deadline",
                ownerId: d.ownerId,
                fencingToken: currentLease.fencingToken.toString(),
                leaseExpiresAt: currentLease.leaseExpiresAt.toISOString(),
              });
              continue;
            }

            const deadline = Promise.race([
              leaderSleep(remainingMs),
              stopSignal,
            ]).then(() =>
              stopped
                ? ({ kind: "stopped" } as const)
                : ({ kind: "deadline" } as const),
            );
            const outcome = await Promise.race([
              renew(d.db, currentLease, leaseMs).then((lease) => ({
                kind: "renewed" as const,
                lease,
              })),
              deadline,
            ]);

            if (outcome.kind === "stopped") break;
            if (outcome.kind === "deadline") {
              ownsLease = false;
              d.log({
                event: "leader-renew-deadline",
                ownerId: d.ownerId,
                fencingToken: currentLease.fencingToken.toString(),
                leaseExpiresAt: currentLease.leaseExpiresAt.toISOString(),
              });
            } else if (outcome.lease) {
              const renewedAt = monotonicNow();
              currentLease = outcome.lease;
              heldLease = outcome.lease;
              currentDeadlineAt = conservativeLeaseDeadline(
                renewedAt,
                outcome.lease,
                renewedAt - renewStartedAt,
              );
            } else {
              ownsLease = false;
              d.log({
                event: "leader-lost",
                ownerId: d.ownerId,
                fencingToken: currentLease.fencingToken.toString(),
              });
            }
          } catch (error) {
            // Ambiguous renewal is treated as loss. Stop starting work; after
            // local in-flight work settles, a guarded release is safe whether
            // this owner still holds the row or has already been fenced out.
            ownsLease = false;
            d.log({
              event: "leader-renew-error",
              ownerId: d.ownerId,
              message: errorMessage(error),
            });
          } finally {
            markLoopTick(LEADER_RENEWAL_LOOP, d.now().getTime(), false);
          }
        }

        await stopActiveLoops();
        await releaseHeldLease();

        if (!stopped) registerElectionHeartbeat();
      }
    } finally {
      await stopActiveLoops();
      await releaseHeldLease();
    }
  };

  const done = coordinate().catch((error) => {
    // A failed coordinator is allowed to go stale in /readyz, but must not
    // become an unhandled rejection when the boot hook intentionally discards
    // the handle.
    try {
      d.log({
        event: "leader-coordinator-crashed",
        ownerId: d.ownerId,
        message: errorMessage(error),
      });
    } catch {
      // The log sink may be the thing that failed. Readiness still exposes the
      // stopped heartbeat.
    }
  });

  return {
    stop: async () => {
      stopped = true;
      stopCoordinator();
      await done;
    },
    done,
  };
}

/**
 * Start the worker topology. Production and development elect one durable
 * database leader; tests default to the direct loop runner unless they
 * explicitly exercise election behavior.
 */
export function startWebhookInboxWorker(
  options: RunLoopOptions = {},
): WebhookInboxWorkerHandle {
  const electionEnabled =
    options.leaderElection ??
    (process.env.NODE_ENV !== "test" && !process.env.VITEST);
  return electionEnabled
    ? startWorkerLeaderCoordinator(options)
    : startLeaderWorkerLoops(options);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Never hold the event loop open on an idle poll during shutdown.
    timer.unref?.();
  });
}

// -----------------------------------------------------------------------
// Boot hook (server.mjs / entry.server)
// -----------------------------------------------------------------------

let started = false;

/**
 * Start the worker exactly once for the lifetime of the process. Called from
 * the server entry (loaded at boot by server.mjs, and by the dev server), so
 * every app process maintains election standby and only the durable leader
 * drains in-process. A no-op under test — worker polling must never run inside
 * vitest.
 */
export function ensureWebhookInboxWorkerStarted(): void {
  if (started) return;
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  started = true;
  startWebhookInboxWorker();
}
