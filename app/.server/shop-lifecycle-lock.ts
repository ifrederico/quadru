import { type Prisma } from "@prisma/client";

// Lifecycle transactions can legitimately wait behind teardown's bounded
// provider revoke (10s). Prisma's default 5s interactive-transaction timeout
// would otherwise turn the advisory lock into a deterministic reinstall or
// schedule-seed failure under exactly the contention it is meant to serialize.
export const SHOP_LIFECYCLE_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 20_000,
} as const;

/**
 * Serialize installation, teardown, disconnect, and durable-schedule lifecycle
 * decisions for one shop across every app process.
 *
 * The lock is transaction-scoped, so PostgreSQL releases it on commit, rollback,
 * connection loss, or process death. Callers must acquire it before reading the
 * lifecycle row they intend to act on; reading first would merely move the race
 * in front of the lock.
 */
export async function lockShopLifecycle(
  tx: Prisma.TransactionClient,
  shop: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1
    FROM pg_advisory_xact_lock(
      hashtextextended(${`shop-lifecycle:${shop}`}, 0)
    )
  `;
}
