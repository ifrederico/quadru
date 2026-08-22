// -----------------------------------------------------------------------
// The one structured-log sink the background workers and drains emit through.
//
// Every alert in docs/monitoring.md section 4 selects on `type`, and the
// catch-all (L12) selects on `level='error'` — so a line missing either field
// is not merely uninteresting, it is INVISIBLE to the query that exists to
// catch the failure nobody predicted. Each worker used to hand-roll its own
// `console.log(JSON.stringify({ type: "...", level: "info", ...record }))`,
// which is exactly how one of them (retention) shipped without `level` at all
// while its sweep-error lines were the ones L12 most wanted.
//
// `level` is SEEDED, not fixed: the record spreads AFTER it, so a call site
// that knows better says so (`log({ event: "sweep-error", level: "error" })`)
// and the seeded default only covers the ordinary informational line.
// -----------------------------------------------------------------------

/** One structured line's payload: the fields that follow `type`/`level`. */
export type LogRecord = Record<string, unknown>;

export type LogSink = (record: LogRecord) => void;

export interface LogSinkOptions {
  /**
   * Route `level: "warn"` and `level: "error"` lines to stderr instead of
   * stdout. Off by default — journald captures both streams under the same
   * unit, and the worker sinks have always written every line to stdout, so
   * flipping them would only churn the journal. The billing gate opts in
   * because its degraded-path lines are the only runtime evidence that the
   * gate failed open, and stderr keeps them visible without a log shipper.
   */
  stderrForWarnAndAbove?: boolean;
}

/**
 * Build the JSON-line sink for one log `type`. The returned function stamps
 * `{ type, level: "info" }` ahead of the record, so every line it emits is
 * selectable by both alert dimensions without the call site remembering.
 */
export function createLogSink(
  type: string,
  options: LogSinkOptions = {},
): LogSink {
  return (record: LogRecord): void => {
    const line = JSON.stringify({ type, level: "info", ...record });
    if (
      options.stderrForWarnAndAbove &&
      (record.level === "warn" || record.level === "error")
    ) {
      console.error(line);
      return;
    }
    console.log(line);
  };
}
