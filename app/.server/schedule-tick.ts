// -----------------------------------------------------------------------
// The guarded compare-and-set that claims one durable-timer tick.
//
// Both scheduled drains (retention.ts, reconciliation-schedule.ts) advance a
// schedule row's `runAfter` by a full interval BEFORE doing the work, guarded on
// the EXACT runAfter they observed. That ordering is the whole idempotency
// argument: two overlapping drains both see the row as due, both try to advance
// it, and only one guarded update matches a row — the loser's `updateMany`
// reports zero and it skips the tick instead of running it a second time.
//
// It is written once here because getting it wrong is silent: an unguarded
// update, or advancing after the run, turns "at most once per interval" into
// "once per racing drain" with nothing in the logs to say so.
// -----------------------------------------------------------------------

/**
 * The single Prisma delegate method a claim needs, typed structurally over the
 * table's identity columns so a generated delegate satisfies it directly — no
 * cast, no `any`, and the `where` a caller passes is still checked against the
 * shape it declared.
 */
export interface ScheduleTickDelegate<TWhere> {
  updateMany(args: {
    where: TWhere & { runAfter: Date };
    data: { runAfter: Date };
  }): Promise<{ count: number }>;
}

export interface ClaimScheduleTickParams<TWhere> {
  /** Identity of the schedule row: `{ id }` for a singleton, `{ shop }` for a
   *  per-shop row. Merged with the observed runAfter to form the CAS guard. */
  where: TWhere;
  /** The runAfter this drain read. The claim only lands while the row still
   *  carries it. */
  observedRunAfter: Date;
  /** Wall clock for this drain pass; the next tick is one interval past it. */
  now: Date;
  intervalMs: number;
}

/**
 * Claim a due tick. Returns true when THIS caller won it and must do the work,
 * false when a concurrent drain claimed it first (in which case the caller must
 * do nothing at all — the winner is already running it).
 */
export async function claimScheduleTick<TWhere extends object>(
  delegate: ScheduleTickDelegate<TWhere>,
  params: ClaimScheduleTickParams<TWhere>,
): Promise<boolean> {
  const nextRunAt = new Date(params.now.getTime() + params.intervalMs);
  const claim = await delegate.updateMany({
    where: { ...params.where, runAfter: params.observedRunAfter },
    data: { runAfter: nextRunAt },
  });
  return claim.count === 1;
}
