import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RelativeTime } from "../app/components/RelativeTime";
import {
  relativeTimeRefreshMs,
  startRelativeTimeClock,
} from "../app/lib/relative-time";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const NOW = Date.parse("2026-07-26T12:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("relativeTimeRefreshMs", () => {
  it("targets the next label flip, not a full unit from now", () => {
    // 2 minutes old: "2 minutes ago" flips to 3 at the 2.5-minute boundary,
    // 30 seconds away — not a minute away.
    expect(relativeTimeRefreshMs("2026-07-26T11:58:00.000Z", NOW)).toBe(
      MINUTE_MS / 2,
    );
    // Exactly 3 hours old: flips to "4 hours ago" at 3.5 hours, half an hour
    // away.
    expect(relativeTimeRefreshMs("2026-07-26T09:00:00.000Z", NOW)).toBe(
      HOUR_MS / 2,
    );
    // Six days old: flips at 6.5 days, half a day away.
    expect(relativeTimeRefreshMs("2026-07-20T12:00:00.000Z", NOW)).toBe(
      DAY_MS / 2,
    );
  });

  it("catches a flip that is imminent at mount (the 149-minute case)", () => {
    // 149 minutes old reads "2 hours ago" and must become "3 hours ago" at the
    // 150-minute half-boundary, one minute away. The old full-unit cadence
    // waited an hour and showed a stale label the whole time.
    const event = new Date(NOW - 149 * MINUTE_MS).toISOString();
    expect(relativeTimeRefreshMs(event, NOW)).toBe(MINUTE_MS);
  });

  it("never schedules a zero or negative delay at an exact boundary", () => {
    // Exactly on the 2.5-minute flip: the next delay is clamped to at least a
    // second rather than 0, so a mount straddling a boundary cannot busy-loop.
    const event = new Date(NOW - 2.5 * MINUTE_MS).toISOString();
    const delay = relativeTimeRefreshMs(event, NOW);
    expect(delay).not.toBeNull();
    expect(delay!).toBeGreaterThanOrEqual(1_000);
  });

  it("schedules nothing it cannot format", () => {
    expect(relativeTimeRefreshMs(null, NOW)).toBeNull();
    expect(relativeTimeRefreshMs("not a timestamp", NOW)).toBeNull();
  });
});

describe("startRelativeTimeClock", () => {
  it("recomputes on mount and then on the label's own cadence", () => {
    vi.useFakeTimers({ now: NOW });
    const ticks: number[] = [];

    const stop = startRelativeTimeClock("2026-07-26T11:58:00.000Z", (nowMs) =>
      ticks.push(nowMs),
    );

    // The mount read: this is what replaces the server's text with the
    // browser's answer once hydration has succeeded.
    expect(ticks).toEqual([NOW]);

    // Two minutes old at mount: "2 minutes ago" flips at the 2.5-minute
    // boundary (30s away), then each following flip is a minute apart.
    vi.advanceTimersByTime(MINUTE_MS);
    vi.advanceTimersByTime(MINUTE_MS);
    expect(ticks).toEqual([
      NOW,
      NOW + MINUTE_MS / 2,
      NOW + MINUTE_MS / 2 + MINUTE_MS,
    ]);

    stop();
    vi.advanceTimersByTime(10 * MINUTE_MS);
    expect(ticks).toEqual([
      NOW,
      NOW + MINUTE_MS / 2,
      NOW + MINUTE_MS / 2 + MINUTE_MS,
    ]);
  });

  it("slows down as the label ages out of minutes", () => {
    vi.useFakeTimers({ now: NOW });
    const ticks: number[] = [];

    const stop = startRelativeTimeClock("2026-07-26T11:01:00.000Z", (nowMs) =>
      ticks.push(nowMs),
    );

    // Starts at 59 minutes: the 59.5-minute boundary (30s away) tips the label
    // into hours, and the wake-up after that targets the 1.5-hour flip — a
    // 30.5-minute wait, not another minute. That widening gap IS the slowdown.
    vi.advanceTimersByTime(MINUTE_MS);
    vi.advanceTimersByTime(30 * MINUTE_MS);
    expect(ticks).toEqual([NOW, NOW + MINUTE_MS / 2, NOW + 31 * MINUTE_MS]);

    // The next flip is the 2.5-hour boundary, a full hour past the 1.5-hour
    // tick: thirty more minutes fire nothing.
    vi.advanceTimersByTime(30 * MINUTE_MS);
    expect(ticks).toEqual([NOW, NOW + MINUTE_MS / 2, NOW + 31 * MINUTE_MS]);

    stop();
  });

  it("stops after one read when the timestamp cannot be parsed", () => {
    vi.useFakeTimers({ now: NOW });
    const ticks: number[] = [];

    const stop = startRelativeTimeClock("not a timestamp", (nowMs) =>
      ticks.push(nowMs),
    );

    vi.advanceTimersByTime(10 * DAY_MS);
    expect(ticks).toEqual([NOW]);

    stop();
  });
});

// The suite runs in vitest's node environment with no jsdom and no
// @testing-library/react, so a component can be server-rendered here but not
// mounted. The mount behaviour is covered above, through the DOM-free clock
// the effect delegates to; what is asserted here is the server HTML the
// browser has to hydrate.
describe("RelativeTime", () => {
  it("renders the server's own clock, with nothing React can trip over", () => {
    vi.useFakeTimers({ now: NOW });

    const markup = renderToStaticMarkup(
      React.createElement(RelativeTime, { iso: "2026-07-26T11:58:00.000Z" }),
    );

    expect(markup).toBe("<span>2 minutes ago</span>");
    // suppressHydrationWarning is a React directive, not an attribute: it must
    // not reach the HTML the browser hydrates.
    expect(markup.toLowerCase()).not.toContain("suppresshydrationwarning");
  });

  it("renders an empty element when there is no timestamp", () => {
    expect(
      renderToStaticMarkup(React.createElement(RelativeTime, { iso: null })),
    ).toBe("<span></span>");
  });

  it("keeps table-cell labels on one line", () => {
    vi.useFakeTimers({ now: NOW });

    expect(
      renderToStaticMarkup(
        React.createElement(RelativeTime, {
          iso: "2026-07-26T11:59:40.000Z",
          nowrap: true,
        }),
      ),
    ).toBe('<span style="white-space:nowrap">just now</span>');
  });
});
