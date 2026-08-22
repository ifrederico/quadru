-- Only one app process may run the background worker loops at a time.
-- The row is retained across releases so fencingToken remains monotonic.
CREATE TABLE "WorkerLeaderLease" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "fencingToken" BIGINT NOT NULL DEFAULT 0,
  "leaseExpiresAt" TIMESTAMP(3) NOT NULL,
  "heartbeatAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "WorkerLeaderLease_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WorkerLeaderLease_leaseExpiresAt_idx"
  ON "WorkerLeaderLease"("leaseExpiresAt");
