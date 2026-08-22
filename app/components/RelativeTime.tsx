import { useEffect, useState } from "react";

import { formatRelativeTime } from "../lib/format";
import { startRelativeTimeClock } from "../lib/relative-time";

interface RelativeTimeProps {
  /** ISO timestamp. null renders nothing, for rows with no date yet. */
  iso: string | null;
  /** Keeps "5 minutes ago" on one line, for table cells. */
  nowrap?: boolean;
}

/**
 * The only place in the app that reads a clock while rendering.
 *
 * "5 minutes ago" is computed from the current time, so the server render and
 * the hydration render disagree whenever a minute boundary falls between them.
 * React reports that as a text mismatch (#425), fails the hydration (#418) and
 * throws away the server HTML for a full client render (#423), which is the
 * flicker merchants saw on load.
 *
 * suppressHydrationWarning tells React to leave this element's text exactly as
 * the server wrote it, so hydration succeeds no matter which side of a minute
 * boundary the browser is on. The effect then reads the browser's own clock
 * right after mount and replaces the text through a normal render, and keeps
 * doing so on a cadence matched to the granularity showing (see
 * startRelativeTimeClock). The interval is cleared on unmount.
 *
 * Callers pass the raw timestamp and nothing else: no loader has to thread a
 * render origin through its payload to keep the two renders agreeing, and a
 * page left open no longer insists it refreshed "just now" an hour later.
 */
export function RelativeTime({ iso, nowrap }: RelativeTimeProps) {
  // null until mounted. Both the server render and the hydration render fall
  // back to Date.now(); only the mounted one is allowed to change the text.
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => startRelativeTimeClock(iso, setNowMs), [iso]);

  return (
    <span
      suppressHydrationWarning
      style={nowrap ? { whiteSpace: "nowrap" } : undefined}
    >
      {formatRelativeTime(iso, nowMs ?? Date.now())}
    </span>
  );
}
