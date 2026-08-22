import type { PrismaClient } from "@prisma/client";

/**
 * A single durable lease gates ALL background loops in webhook-inbox-worker.
 *
 * This is intentionally a topology lock, not a throughput primitive. Inventory
 * synchronization still relies on process-local per-link serialization and echo
 * suppression, so production must run one active worker leader. The monotonically
 * increasing token fences every lease mutation; downstream provider effects do
 * not yet carry this token and therefore must not be run by multiple leaders.
 */
export const WORKER_LEADER_LEASE_ID = "webhook-worker";
export const DEFAULT_WORKER_LEADER_LEASE_MS = 45_000;
export const DEFAULT_WORKER_LEADER_RENEW_INTERVAL_MS = 10_000;
export const DEFAULT_WORKER_LEADER_STANDBY_POLL_MS = 5_000;

export interface WorkerLeaderLease {
  id: string;
  ownerId: string;
  fencingToken: bigint;
  leaseExpiresAt: Date;
  heartbeatAt: Date;
  /** Remaining lease lifetime measured by PostgreSQL at RETURNING time.
   *  Coordinators turn this duration into a monotonic local deadline, avoiding
   *  any comparison between the database clock and an app host's wall clock. */
  remainingLeaseMs: number;
}

type WorkerLeaderLeaseRow = WorkerLeaderLease;

function positiveMilliseconds(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return Math.ceil(value);
}

/**
 * Acquire the singleton worker lease when it is absent or expired.
 *
 * PostgreSQL's clock is used for both the expiry predicate and the new deadline,
 * avoiding host-clock skew. ON CONFLICT performs the decision atomically, and a
 * successful takeover increments fencingToken before returning the lease.
 */
export async function acquireWorkerLeaderLease(
  db: PrismaClient,
  ownerId: string,
  leaseMs: number = DEFAULT_WORKER_LEADER_LEASE_MS,
  leaseId: string = WORKER_LEADER_LEASE_ID,
): Promise<WorkerLeaderLease | null> {
  const durationMs = positiveMilliseconds(leaseMs, "leaseMs");
  const rows = await db.$queryRaw<WorkerLeaderLeaseRow[]>`
    INSERT INTO "WorkerLeaderLease" (
      "id",
      "ownerId",
      "fencingToken",
      "leaseExpiresAt",
      "heartbeatAt",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${leaseId},
      ${ownerId},
      1,
      (clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::double precision * interval '1 millisecond'),
      (clock_timestamp() AT TIME ZONE 'UTC'),
      (clock_timestamp() AT TIME ZONE 'UTC'),
      (clock_timestamp() AT TIME ZONE 'UTC')
    )
    ON CONFLICT ("id") DO UPDATE
    SET
      "ownerId" = EXCLUDED."ownerId",
      "fencingToken" = "WorkerLeaderLease"."fencingToken" + 1,
      "leaseExpiresAt" =
        (clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::double precision * interval '1 millisecond'),
      "heartbeatAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
      "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "WorkerLeaderLease"."leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
    RETURNING
      "id",
      "ownerId",
      "fencingToken",
      "leaseExpiresAt",
      "heartbeatAt",
      GREATEST(
        0,
        EXTRACT(
          EPOCH FROM (
            "leaseExpiresAt" - (clock_timestamp() AT TIME ZONE 'UTC')
          )
        ) * 1000
      )::double precision AS "remainingLeaseMs"
  `;
  return rows[0] ?? null;
}

/**
 * Extend a live lease only when id, owner and fencing token still agree.
 * Returning null means ownership was lost (including expiry); the caller must
 * stop starting work immediately and return to election standby.
 */
export async function renewWorkerLeaderLease(
  db: PrismaClient,
  lease: WorkerLeaderLease,
  leaseMs: number = DEFAULT_WORKER_LEADER_LEASE_MS,
): Promise<WorkerLeaderLease | null> {
  const durationMs = positiveMilliseconds(leaseMs, "leaseMs");
  const rows = await db.$queryRaw<WorkerLeaderLeaseRow[]>`
    UPDATE "WorkerLeaderLease"
    SET
      "leaseExpiresAt" =
        (clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::double precision * interval '1 millisecond'),
      "heartbeatAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
      "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "id" = ${lease.id}
      AND "ownerId" = ${lease.ownerId}
      AND "fencingToken" = ${lease.fencingToken}
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    RETURNING
      "id",
      "ownerId",
      "fencingToken",
      "leaseExpiresAt",
      "heartbeatAt",
      GREATEST(
        0,
        EXTRACT(
          EPOCH FROM (
            "leaseExpiresAt" - (clock_timestamp() AT TIME ZONE 'UTC')
          )
        ) * 1000
      )::double precision AS "remainingLeaseMs"
  `;
  return rows[0] ?? null;
}

/**
 * Expire a lease voluntarily. The row and token are retained so the next
 * acquisition increments a monotonic fence rather than restarting at one.
 */
export async function releaseWorkerLeaderLease(
  db: PrismaClient,
  lease: WorkerLeaderLease,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE "WorkerLeaderLease"
    SET
      "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
      "heartbeatAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
      "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "id" = ${lease.id}
      AND "ownerId" = ${lease.ownerId}
      AND "fencingToken" = ${lease.fencingToken}
    RETURNING "id"
  `;
  return rows.length === 1;
}
