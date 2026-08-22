// -----------------------------------------------------------------------
// Liveness heartbeat for the worker's loops (to-do.md P2-11.4).
//
// This lived inside webhook-inbox-worker.ts until the catalog crawl was audited
// for a higher page ceiling (to-do.md P2-10.5). A long-running JOB has to be able to
// stamp progress on the loop that is running it, and the modules that host such
// jobs are imported BY webhook-inbox-worker.ts for their handler registration
// (`import "./catalog-rebuild-job"`). Importing the worker back from a handler
// would close that cycle around a side-effect import, where evaluation order
// decides whether the registration runs at all. The registry has no dependency
// on the worker, so it lives here instead and both sides import it downward.
// webhook-inbox-worker.ts re-exports the public surface, so /readyz and the
// existing tests keep importing it from where the worker lives.
//
// /readyz has to answer "is worker coordination actually running in THIS
// process", and the only honest place to answer it is here. An elected process
// registers the work loops plus leader renewal; a contending process registers
// leader-election standby. The durable row says which process owns the topology,
// while this heartbeat proves the process serving the probe is still scheduled
// and able to participate. A restart that silently no-op'd is exactly the
// failure the deploy gate exists to catch.
//
// IN-FLIGHT IS NOT STALE, BUT IT IS NOT INFINITE EITHER. Each loop stamps its
// tick when a pass STARTS and again when it finishes, and reports whether a pass
// is currently running. A sync-job drain runs every second but a single
// reconcile job it picks up runs for minutes, so "last tick older than 5x the
// interval" would otherwise call a perfectly healthy worker dead and take the
// app out of the load balancer for doing its job.
//
// An UNBOUNDED in-flight window, though, is a way for a dead worker to report
// itself healthy forever. supervise() catches a throw and logs it, and that log
// sink is itself a real crash source (the header of drainLoop names it). A loop
// that dies mid-pass leaves inFlight set, so a rule of "in-flight is never
// stale" would suppress staleness for the entire life of the process. Hence
// WORKER_MAX_IN_FLIGHT_MS: generously above the longest legitimate pass, and far
// below "forever". The stamp that clears inFlight is also in a `finally`, so the
// only way to stay in flight is to genuinely never return.
//
// What this detects, then, is a loop that stopped being scheduled at all, and a
// loop that stopped returning. A loop merely wedged inside a pass for a few
// minutes is a different failure with a different owner: the durable queue's
// lease expiry re-claims the row, and the metrics line reports it.
// -----------------------------------------------------------------------

/** The loop name the sync-job drain registers under. Shared rather than
 *  repeated as a literal, because markWorkerLoopProgress callers live in other
 *  modules and a typo there is a silent no-op, not an error. */
export const SYNC_JOB_DRAIN_LOOP = "sync-job-drain";

/** A loop is considered stale once it has been idle for this many intervals. */
export const WORKER_STALE_INTERVAL_MULTIPLIER = 5;

/**
 * Ceiling on a single in-flight pass WITHOUT PROGRESS. Past this, a loop that
 * still claims to be working is reported stale no matter what its interval is.
 *
 * This is a no-progress budget, not a pass-duration budget, and the difference
 * is what makes it independent of SWEEP_MAX_PAGES. A single CATALOG_REBUILD is
 * SWEEP_MAX_PAGES sequential pages paced by Shopify's cost-bucket restore:
 * several minutes at today's 20, and 20-30 at the 100 this branch trialled and
 * did not adopt. A DURATION budget would have to be re-derived every time that
 * constant moves, and raising it to cover the longest legitimate pass buys the
 * coverage by making the check useless for everything else: a loop genuinely
 * wedged for half an hour would read as healthy. Instead the crawl stamps
 * markWorkerLoopProgress between pages, so a long crawl reads as MAKING PROGRESS
 * at any ceiling and this budget keeps measuring the thing it was written to
 * measure, which is a loop that has stopped moving at all.
 */
export const WORKER_MAX_IN_FLIGHT_MS = 15 * 60_000;

interface LoopHeartbeat {
  intervalMs: number;
  lastTickAtMs: number;
  inFlight: boolean;
}

interface WorkerLoopHealth {
  name: string;
  intervalMs: number;
  /** Time since this loop last started, progressed, or finished a pass. */
  idleMs: number;
  inFlight: boolean;
  stale: boolean;
}

export interface WorkerHealth {
  started: boolean;
  /** Milliseconds since startWebhookInboxWorker ran; null when it never did. */
  uptimeMs: number | null;
  loops: WorkerLoopHealth[];
  /** Names of the loops that are stale, for the readiness `failed` list. */
  staleLoops: string[];
}

let workerStartedAtMs: number | null = null;
const loopHeartbeats = new Map<string, LoopHeartbeat>();

export function resetWorkerHeartbeat(startedAtMs: number): void {
  workerStartedAtMs = startedAtMs;
  loopHeartbeats.clear();
}

export function registerLoopHeartbeat(
  name: string,
  intervalMs: number,
  nowMs: number,
): void {
  loopHeartbeats.set(name, { intervalMs, lastTickAtMs: nowMs, inFlight: false });
}

export function markLoopTick(
  name: string,
  nowMs: number,
  inFlight: boolean,
): void {
  const heartbeat = loopHeartbeats.get(name);
  if (!heartbeat) return;
  heartbeat.lastTickAtMs = nowMs;
  heartbeat.inFlight = inFlight;
}

/**
 * Stamp progress from INSIDE a pass that is still running.
 *
 * Long work reports here so WORKER_MAX_IN_FLIGHT_MS stays a no-progress budget
 * rather than a pass-duration budget: the whole-store catalog crawl calls this
 * between pages, so a 25-minute crawl is a healthy loop that ticked 100 times
 * and not one impossibly long pass that turns /readyz red mid-deploy.
 *
 * Only stamps a loop that is ALREADY in flight. A caller that is not running
 * under this loop (a test, a job invoked directly) must not be able to refresh
 * an idle loop's clock and hide a loop that stopped being scheduled, which is
 * the OTHER failure this heartbeat exists to catch, and the one no amount of
 * progress reporting should be able to mask. An unregistered name is a no-op
 * for the same reason.
 */
export function markWorkerLoopProgress(
  name: string,
  nowMs: number = Date.now(),
): void {
  const heartbeat = loopHeartbeats.get(name);
  if (!heartbeat || !heartbeat.inFlight) return;
  heartbeat.lastTickAtMs = nowMs;
}

/**
 * Snapshot the worker's liveness for the readiness probe. `nowMs` is injectable
 * for the same reason the rest of the worker takes a clock: staleness
 * arithmetic has to be assertable without sleeping in a test.
 */
export function getWorkerHealth(nowMs: number = Date.now()): WorkerHealth {
  if (workerStartedAtMs === null) {
    return { started: false, uptimeMs: null, loops: [], staleLoops: [] };
  }

  const loops: WorkerLoopHealth[] = [];
  const staleLoops: string[] = [];
  for (const [name, heartbeat] of loopHeartbeats) {
    const idleMs = Math.max(0, nowMs - heartbeat.lastTickAtMs);
    // In flight, the question is "has this pass gone impossibly long without
    // reporting progress"; between passes it is "has this loop stopped being
    // scheduled". Two different budgets, because a pass legitimately outruns
    // its own interval.
    const stale = heartbeat.inFlight
      ? idleMs > WORKER_MAX_IN_FLIGHT_MS
      : idleMs > heartbeat.intervalMs * WORKER_STALE_INTERVAL_MULTIPLIER;
    if (stale) staleLoops.push(name);
    loops.push({
      name,
      intervalMs: heartbeat.intervalMs,
      idleMs,
      inFlight: heartbeat.inFlight,
      stale,
    });
  }

  return {
    started: true,
    uptimeMs: Math.max(0, nowMs - workerStartedAtMs),
    loops,
    staleLoops,
  };
}

/** Test-only: forget that a worker ever ran in this process. */
export function resetWorkerHealthForTests(): void {
  workerStartedAtMs = null;
  loopHeartbeats.clear();
}
