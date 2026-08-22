import { PrismaClient } from "@prisma/client";

// -----------------------------------------------------------------------
// Process-wide interactive-transaction budget (to-do.md P2-10.5)
//
// THE DEFAULT IS SHORT ON PURPOSE, AND THAT IS A REVERSAL. This file briefly
// carried timeout 55,000 / maxWait 10,000, so that every optionless
// prisma.$transaction in the app inherited a budget sized for ONE caller: a
// read-model writer blocked behind an index flip. The reasoning was that setting
// it here made "no waiter anywhere is on the 5s default" true by construction.
// It did. It also made something far worse true by construction, and the
// direction of the default is what fixes it.
//
// WHY THE GLOBAL RAISE WAS THE WRONG SHAPE.
//
// A transaction's timeout is not just how long it may take to fail. It is how
// long it may HOLD A POOLED CONNECTION. DATABASE_URL carries no pool parameters,
// so Prisma's pool is num_physical_cpus * 2 + 1, which on the 2-vCPU
// single-process box (to-do.md V9.6) is about FIVE connections, shared by the
// embedded app, the webhook inbox drain and inventory sync. Raising the global
// budget from 5s to 55s multiplied by eleven the worst-case time any one of
// those five could be unavailable to everybody else.
//
// The raise then had to be walked back call site by call site, and the walk-back
// was already incomplete. Two more request-triggered writers were found taking a
// BLOCKING pg_advisory_xact_lock on the long budget, both fired DETACHED (void)
// from request handlers:
//
//   persistSidekickCatalogCounts locks sidekick:COUNTS:<shop> and is fired void
//   from getComparisonContext on EVERY Catalog page load.
//   enqueueExclusiveSyncJob locks sync-job-admission:<type>:<shop>. Paid
//   authentication and Sidekick repair paths call it without awaiting it.
//
// Both keys are per shop, so a merchant switching tabs serializes them against
// themselves. Each loser used to release its connection after 5s and instead
// held one of five for up to 55s with NOTHING AWAITING IT.
//
// THE OLD RATIONALE HERE READ THE CRITERION BACKWARDS. It said the long budget
// was "accepted only for paths where nothing is waiting on the connection being
// returned". Nothing waiting on the result is exactly what makes a long hold
// INVISIBLE: no request stalls at the call site, no error is logged, and the
// damage lands somewhere else entirely (page loads, the /readyz database check
// and the inbox drain failing their own maxWait, Sidekick tools degrading past
// SIDEKICK_DEADLINE_MS). What matters about a held connection is not who is
// waiting on the holder, it is that the connection is unavailable to everyone
// else.
//
// SO THE DEFAULT IS INVERTED. The client keeps the SHORT budget, and every
// transaction that takes a BLOCKING advisory lock asks for its own budget
// EXPLICITLY, at the call site, next to the reasoning — the longest of them
// being SIDEKICK_WORKER_WRITE_TIMEOUT_MS in app/.server/sidekick-read-model.ts,
// with every lock HOLDER strictly under DATABASE_LOCK_TIMEOUT_MS below and the
// one WAITER sized as lock_timeout plus its own work (to-do.md retired item:
// advisory-lock budgets).
// What that buys:
//
//   - A NEW optionless call site inherits the SAFE short budget. Under the raise
//     it silently inherited a 55s connection hold, and nothing at the point of
//     the mistake said so. The audit burden of "which call sites must opt back
//     down" disappears, because the list of opt-UPs is short, explicit and
//     grep-able, while the list of opt-downs was every transaction in the app.
//   - The failure mode of getting it wrong flips from "one shop's page load
//     starves the whole process" to "one transaction that needed longer fails
//     with a catchable P2028, loudly, on the path that needed it".
//
// The numbers here are Prisma's own defaults, restated rather than inherited.
// Pinning them means a Prisma upgrade that changes its defaults cannot silently
// move every budget in the app, and it gives the ordering assertions in
// tests/prisma-transaction-budget.test.ts a real constant to check against
// instead of a number copied out of Prisma's changelog.
export const PRISMA_DEFAULT_TRANSACTION_OPTIONS = {
  timeout: 5_000,
  maxWait: 2_000,
} as const;

/** The statement_timeout carried on the production DATABASE_URL (to-do.md
 *  V9.5). Not applied from here (it is a connection-string parameter); declared
 *  so the explicit long budgets can be checked against it. */
export const DATABASE_STATEMENT_TIMEOUT_MS = 60_000;

/** The lock_timeout carried on the same production DATABASE_URL (to-do.md V9.5),
 *  where it was sized for the 20s lockShopLifecycle budget and NOT for an index
 *  flip. Declared here for the same reason as statement_timeout: it is not
 *  applied from this file, but it is the setting that actually cancels a waiter
 *  blocked on pg_advisory_xact_lock, so every in-repo budget that sits behind
 *  that lock has to be checked against it rather than against the two settings
 *  that are easier to remember.
 *
 *  The failure this closes is specifically a SILENT one: a test database URL
 *  carries none of the V9.5 options, so a suite that holds a lock for a few
 *  seconds passes whether or not the flip fits under 30s in production. The
 *  ordering assertion in tests/prisma-transaction-budget.test.ts is what makes
 *  the four numbers unable to look consistent while the one that binds sits
 *  below them all. */
export const DATABASE_LOCK_TIMEOUT_MS = 30_000;

function createPrismaClient(): PrismaClient {
  return new PrismaClient({
    transactionOptions: { ...PRISMA_DEFAULT_TRANSACTION_OPTIONS },
  });
}

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient;
}

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = createPrismaClient();
  }
}

const prisma = global.prismaGlobal ?? createPrismaClient();

export default prisma;
