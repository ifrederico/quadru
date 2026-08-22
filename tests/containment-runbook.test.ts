import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

// Only a string constant is imported below, but the module it lives in pulls in
// the Prisma client at import time; this suite must not open a real connection.
vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import { SUSPENDED_BASELINE_MESSAGE } from "../app/.server/reconcile-job";

// -----------------------------------------------------------------------
// The containment runbook in docs/deployment.md is executed by a human, at 3am,
// against production, one statement at a time. Nothing runs it in CI and nothing
// type-checks it, which is exactly why the mistakes it can contain are the
// expensive kind: its steps are irreversible and its blast radius is every
// merchant on the instance.
//
// So the properties that make the steps SAFE TO FOLLOW IN ORDER are asserted
// here, the same way tests/deploy-workflow.test.ts asserts the deploy workflow's
// wiring. These are not style checks. Each one is a defect a reviewer found in
// the section as written:
//
//   * step 1 offers `AND shop = '<domain>'` to contain ONE store, while steps 2
//     and 3 had no shop predicate at all. An operator containing one store, doing
//     exactly what the page says in the order it says it, dead-lettered the
//     confirmed baselines of every OTHER merchant on the instance. They get a
//     critical banner, lose the review they already gave, and their sync sits
//     idle until they notice and re-confirm, over an incident that never touched
//     them. Scoping steps 2 and 3 to the shops step 1 actually suspended makes
//     the two impossible to drift apart.
//   * SyncJob.lastError is MERCHANT-VISIBLE (app/routes/app.settings.tsx renders
//     it verbatim in a critical banner), so the note the runbook told operators
//     to write there was being shown to merchants as the explanation for their
//     failed sync.
// -----------------------------------------------------------------------

const DEPLOYMENT_DOC = fs.readFileSync(
  path.join(__dirname, "..", "docs", "deployment.md"),
  "utf8",
);

/** The runbook section only. Assertions must not accidentally pass because some
 *  unrelated part of the deployment doc happens to contain the text. */
function containmentSection(): string {
  const start = DEPLOYMENT_DOC.indexOf("## Containing a bad inventory release");
  expect(start).toBeGreaterThan(-1);
  const rest = DEPLOYMENT_DOC.slice(start + 1);
  const end = rest.indexOf("\n## ");
  return end === -1 ? rest : rest.slice(0, end);
}

/** Every fenced ```sql block in the section, in document order. */
function sqlBlocks(section: string): string[] {
  return [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) =>
    match[1],
  );
}

/** The one SQL block in the section matching `pattern`. */
function theBlockMatching(pattern: RegExp): string {
  const matches = sqlBlocks(containmentSection()).filter((block) =>
    pattern.test(block),
  );
  expect(matches).toHaveLength(1);
  return matches[0];
}

/** Step 2: the statement that retires queued baselines. */
function cancelBlock(): string {
  return theBlockMatching(/UPDATE\s+"SyncJob"/);
}

/** Step 3: the read that shows what is already mid-sweep. */
function inFlightBlock(): string {
  return theBlockMatching(/FROM\s+"SyncLock"/);
}

/** The scoping subselect steps 2 and 3 must both carry: "the shops step 1
 *  suspended", derived rather than retyped. Whitespace-insensitive, because the
 *  doc is free to reformat it. */
function scopedToSuspendedShops(block: string): boolean {
  return /shop\s+IN\s*\(\s*SELECT\s+shop\s+FROM\s+"ShopSettings"\s+WHERE\s+"inventorySyncSuspendedAt"\s+IS\s+NOT\s+NULL\s*\)/i.test(
    block.replace(/\s+/g, " "),
  );
}

describe("the containment runbook cannot spill past the shops it suspended", () => {
  it("step 2's job cancellation is scoped to the suspended shops", () => {
    // Unscoped, this statement is the one that hurts bystanders: it is
    // irreversible by design (the runbook says not to uncancel), so a merchant
    // caught by it has to re-review to get their sync back.
    const cancel = cancelBlock();

    expect(cancel).toContain("DEAD_LETTER");
    expect(scopedToSuspendedShops(cancel)).toBe(true);
  });

  it("step 3's in-flight check is scoped to the suspended shops", () => {
    // Unscoped, this lists PROCESSING runs for shops that were never part of the
    // incident, and the only remedy the step offers is stopping the service. It
    // invites an outage over an unrelated run.
    const inFlight = inFlightBlock();

    expect(inFlight).toContain("PROCESSING");
    expect(scopedToSuspendedShops(inFlight)).toBe(true);
  });

  it("step 3 reads the sync lock, so drain-initiated sweeps are not invisible", () => {
    // SyncJob rows exist only for the durable baseline path. The periodic
    // reconciliation drain calls reconcileInventory directly — no job row —
    // and it fires precisely when drift is detected, i.e. during exactly this
    // incident. A SyncJob-only query answering "zero rows" while a
    // drain-initiated sweep writes to completion is a silent containment
    // failure: the operator keeps the service up believing nothing is
    // mid-sweep. Every reconcile, whoever started it, holds SyncLock for the
    // duration, so that is the table the check must read; the SyncJob join is
    // only enrichment (progress for durable jobs, NULL job_id marking a
    // drain-initiated run).
    const inFlight = inFlightBlock();

    expect(inFlight.replace(/\s+/g, " ")).toContain('FROM "SyncLock"');
    expect(inFlight.replace(/\s+/g, " ")).toContain('LEFT JOIN "SyncJob"');
  });

  it("step 3 filters out orphaned locks, so a dead process cannot demand an outage", () => {
    // A SyncLock row is not proof of a live sweep: a process killed mid-sweep
    // (including by this step's own systemctl stop) leaves its row behind, and
    // the usual self-repair — a later run stealing locks older than
    // STALE_SYNC_LOCK_MS — cannot run while the shop is suspended, because a
    // suspended reconcile refuses before it would take the lock. Unfiltered,
    // every re-run of step 3 during the incident re-reports the same orphan as
    // a live sweep, and the step's only remedy is stopping the service.
    const inFlight = inFlightBlock();

    expect(inFlight.replace(/\s+/g, " ")).toContain(
      `"lockedAt" > (now() AT TIME ZONE 'UTC') - interval '20 minutes'`,
    );
  });

  it("operator-written timestamps are stamped as UTC, never as the session clock", () => {
    // The timestamp columns here are naive (TIMESTAMP(3)) and the app writes
    // them as UTC. A bare now() is timestamptz and gets converted to the psql
    // SESSION's TimeZone on assignment — which this repo explicitly refuses to
    // assume is UTC (tests/refresh-lease-timezone.postgres.test.ts). The hold
    // works either way, but the incident timeline ("since when?") and
    // retention's finishedAt-based latency metric would be silently hours off.
    for (const block of sqlBlocks(containmentSection())) {
      expect(block).not.toMatch(/=\s*now\(\)\s*$/m);
      expect(block).not.toMatch(/=\s*now\(\)\s*,/);
    }
    const suspend = theBlockMatching(/SET\s+"inventorySyncSuspendedAt"\s*=\s*\(/);
    expect(suspend).toContain("(now() AT TIME ZONE 'UTC')");
    expect(cancelBlock()).toContain(`"finishedAt" = (now() AT TIME ZONE 'UTC')`);
  });

  it("step 5's restore clears one hold's timestamp, never every hold", () => {
    // Overlapping holds are a supported state: step 1 can hold a single store,
    // and step 4 tells the operator to re-run it as the incident grows. A
    // restore keyed on a bare IS NOT NULL would silently resume writes for
    // shops a DIFFERENT incident is still holding. So step 1 must return the
    // hold's identity (now() is the transaction timestamp — one statement, one
    // identical value) and step 5 must key on it.
    const suspend = theBlockMatching(
      /SET\s+"inventorySyncSuspendedAt"\s*=\s*\(now\(\)/,
    );
    expect(suspend.replace(/\s+/g, " ")).toContain(
      'RETURNING shop, "inventorySyncSuspendedAt"',
    );

    const restore = theBlockMatching(
      /SET\s+"inventorySyncSuspendedAt"\s*=\s*NULL/,
    );
    expect(restore).toMatch(/"inventorySyncSuspendedAt"\s*=\s*'<[^>]+>'/);
    expect(restore.replace(/\s+/g, " ")).not.toContain(
      '"inventorySyncSuspendedAt" IS NOT NULL',
    );
  });

  it("no statement hardcodes a shop domain: later steps derive the scope", () => {
    // The whole point of the subselects. A shop domain typed into more than one
    // statement is a shop domain that can be typed into one of them wrongly, or
    // remembered for the first and forgotten for the second.
    for (const block of sqlBlocks(containmentSection())) {
      expect(block).not.toMatch(/shop\s*=\s*'/);
    }
    // Narrowing to one store is offered exactly once, in step 1's prose, which
    // is the only place an operator has to decide it.
    expect(containmentSection()).toContain("AND shop = '<domain>'");
  });
});

describe("the runbook writes merchant-facing text into merchant-facing columns", () => {
  it("step 2's lastError is exactly the message the job handler would have written", () => {
    // SyncJob.lastError is rendered UNMODIFIED to the merchant. A hand-cancelled
    // job and a job the handler dead-lettered are the same event from the
    // merchant's side, so they must read identically; an operator note like
    // "cancelled by operator during incident 4471" is not an explanation a
    // merchant can do anything with.
    const cancel = cancelBlock();

    // The constant, SQL-escaped exactly as an operator must paste it: a bare
    // apostrophe inside the literal would end the string mid-sentence.
    const sqlEscaped = SUSPENDED_BASELINE_MESSAGE.replace(/'/g, "''");
    expect(cancel).toContain(`"lastError" = '${sqlEscaped}'`);
  });

  it("does not tell operators to put an incident identifier in lastError", () => {
    expect(containmentSection()).not.toMatch(
      /"lastError"\s*=\s*'[^']*incident\s*<id>/i,
    );
  });
});
