// The clock behind formatRelativeTime. The formatter itself stays pure (an
// ISO string plus an origin in, a string out) so a loader, a test and a render
// all get the same answer from the same inputs. What lives here is the other
// half of the problem: WHEN to read the clock again.
//
// Deliberately DOM-free. The RelativeTime component is a thin wrapper over
// these two functions, and vitest runs in a node environment with no jsdom, so
// the scheduling is unit-tested here rather than through a mounted component
// (the same split as attachPolarisTablePaginationListeners in table-pagination).

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long a rendered relative-time label stays true, in milliseconds.
 *
 * The cadence follows the granularity on screen: a label reading in minutes
 * can change a minute from now, one reading in hours cannot change for an
 * hour, and a day-old row has nothing new to say for another day. Home lists
 * dozens of sync events, and every one of them waking up once a minute to
 * reprint "3 days ago" is pure waste.
 *
 * Returns null when there is nothing to schedule: no timestamp at all, or one
 * the Date constructor could not parse. A stopped clock beats a spinning one.
 */
export function relativeTimeRefreshMs(
  iso: string | null,
  nowMs: number,
): number | null {
  if (!iso) return null;
  const eventMs = new Date(iso).getTime();
  if (Number.isNaN(eventMs)) return null;

  // Mirrors formatRelativeTime's own rounding, so the cadence steps up at the
  // same boundaries the text does. A future timestamp (negative minutes) is
  // treated as minute-level: it reads "just now" and is about to become true.
  //
  // The delay targets the NEXT LABEL FLIP, not a full unit from now: the label
  // uses Math.round, so it flips each time the elapsed time crosses
  // (rounded + 0.5) units. A row that mounts 149 minutes old reads "2 hours
  // ago" and must become "3 hours ago" one minute later, at the 150-minute
  // half-boundary, not an hour later. Clamped to at least a second so a mount
  // straddling a boundary cannot busy-loop, and the flip that lands a moment
  // late is indistinguishable to a reader.
  const elapsedMs = nowMs - eventMs;
  const minutes = Math.round(elapsedMs / MINUTE_MS);
  const unitMs =
    minutes < 60 ? MINUTE_MS : Math.round(minutes / 60) < 24 ? HOUR_MS : DAY_MS;
  const rounded = Math.round(elapsedMs / unitMs);
  const nextFlipMs = (rounded + 0.5) * unitMs - elapsedMs;
  return Math.max(nextFlipMs, 1_000);
}

/**
 * Reads the clock once immediately, then again on the cadence above, until the
 * returned stop function is called.
 *
 * The immediate read is the whole point. A component that mounts calls this to
 * replace the server's text with the browser's own answer, which is the moment
 * the two clocks are allowed to disagree: during hydration they are not, and
 * during rendering nobody reads a clock except through this.
 *
 * Self-rescheduling rather than setInterval, so a label that ages out of
 * minutes and into hours slows down with it instead of ticking forever at the
 * granularity it happened to mount with.
 */
export function startRelativeTimeClock(
  iso: string | null,
  onTick: (nowMs: number) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    const nowMs = Date.now();
    onTick(nowMs);
    const delay = relativeTimeRefreshMs(iso, nowMs);
    if (delay === null) return;
    timer = setTimeout(tick, delay);
  };

  tick();

  return () => {
    if (timer !== undefined) clearTimeout(timer);
  };
}
