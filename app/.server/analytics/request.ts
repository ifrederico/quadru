// URL → analytics request state. The pickers write ?preset= / ?start= /
// ?end= / ?compare= and the loader resolves them here, so a pasted URL
// reproduces the exact view and the components stay stateless about it.

import {
  DEFAULT_COMPARISON,
  DEFAULT_PRESET,
  comparisonRange,
  isComparisonMode,
  rangeForPreset,
  shiftDay,
  type ComparisonChoice,
  type DayRange,
} from "../../lib/analytics-periods";

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Three years bounds every honest use (the widest preset is YTD compared
// against last year) while capping what one URL can make daysInRange
// materialize — an authenticated request must not be a memory lever.
const MAX_CUSTOM_RANGE_DAYS = 1096;

// A string that MATCHES the pattern can still name a day that does not
// exist (2026-02-31) or a year no store has data for. Round-tripping
// through the calendar rejects both without a date library.
function isRealDay(day: string): boolean {
  const [y, m, d] = day.split("-").map(Number);
  if (y < 2000 || y > 2100) return false;
  const date = new Date(Date.UTC(y, m - 1, d, 12));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

function spanDays(range: DayRange): number {
  return (
    (Date.parse(`${range.end}T12:00:00Z`) -
      Date.parse(`${range.start}T12:00:00Z`)) /
      86_400_000 +
    1
  );
}

export interface ResolvedRange {
  preset: string;
  range: DayRange;
}

export interface RangePreference {
  preset: string;
  start: string | null;
  end: string | null;
}

/** Validate one explicit picker selection without resolving a rolling range. */
export function parseRangePreference(
  searchParams: URLSearchParams,
): RangePreference | null {
  const preset = searchParams.get("preset");
  if (!preset) return null;

  if (preset !== "custom") {
    if (!rangeForPreset(preset, "2000-01-01")) return null;
    return { preset, start: null, end: null };
  }

  const start = searchParams.get("start") ?? "";
  const end = searchParams.get("end") ?? "";
  if (
    !DAY_PATTERN.test(start) ||
    !DAY_PATTERN.test(end) ||
    !isRealDay(start) ||
    !isRealDay(end)
  ) {
    return null;
  }

  const range = start <= end ? { start, end } : { start: end, end: start };
  if (spanDays(range) > MAX_CUSTOM_RANGE_DAYS) return null;
  return { preset, start: range.start, end: range.end };
}

/**
 * `today` is the shop-zone current day — the caller derives it via
 * toReportDay(new Date(), zone) so "Today" means the merchant's today.
 * Unknown presets and malformed custom bounds fall back to the default
 * preset rather than erroring: a stale bookmarked URL should degrade to a
 * sensible page, not a 400.
 */
export function resolveRange(
  searchParams: URLSearchParams,
  today: string,
): ResolvedRange {
  const selection = parseRangePreference(searchParams);
  if (selection?.preset === "custom") {
    return {
      preset: selection.preset,
      range: { start: selection.start!, end: selection.end! },
    };
  }
  if (selection) {
    return {
      preset: selection.preset,
      range: rangeForPreset(selection.preset, today)!,
    };
  }

  return {
    preset: DEFAULT_PRESET,
    range: rangeForPreset(DEFAULT_PRESET, today)!,
  };
}

/**
 * Use an explicit URL range when present. Otherwise, use the saved shop
 * preference. Invalid stored values fall back to the standard 30-day range.
 */
export function resolveRangeWithPreference(
  searchParams: URLSearchParams,
  today: string,
  preference: RangePreference,
): ResolvedRange {
  if (searchParams.has("preset")) {
    return resolveRange(searchParams, today);
  }

  const preferredParams = new URLSearchParams({
    preset: preference.preset,
  });
  if (preference.start) preferredParams.set("start", preference.start);
  if (preference.end) preferredParams.set("end", preference.end);
  return resolveRange(preferredParams, today);
}

export interface ResolvedComparison {
  compare: ComparisonChoice;
  /** The resolved comparison window — derived from the mode, or the
   *  merchant-picked compareStart/compareEnd for "custom". */
  window: DayRange;
}

/** Resolves ?compare= (plus ?compareStart= for "custom") against the
 *  current period. Malformed custom bounds degrade to the default mode,
 *  same as resolveRange does for the period itself.
 *
 *  A custom window's LENGTH is never a stored fact — chart points pair the
 *  two windows index-for-index, so the window always spans exactly as many
 *  days as the current range, anchored at the merchant's compareStart. The
 *  end is DERIVED, not validated: the growing presets ("Year to date",
 *  "Last 30 days") change their own span every day, so a stored end would
 *  mismatch tomorrow and a bookmarked comparison would silently degrade.
 *
 *  `today` (shop-zone current day) clamps the whole window into history: a
 *  window running past today would pair the period against empty future
 *  days and every delta would read as a fake −100%. */
export function resolveComparison(
  searchParams: URLSearchParams,
  range: DayRange,
  today: string,
): ResolvedComparison {
  const value = searchParams.get("compare") ?? "";

  if (value === "custom") {
    const start = searchParams.get("compareStart") ?? "";
    if (DAY_PATTERN.test(start) && isRealDay(start)) {
      const span = spanDays(range);
      const latestStart = shiftDay(today, -(span - 1));
      const anchor = start <= latestStart ? start : latestStart;
      return {
        compare: "custom",
        window: { start: anchor, end: shiftDay(anchor, span - 1) },
      };
    }
  }

  const mode = isComparisonMode(value) ? value : DEFAULT_COMPARISON;
  return { compare: mode, window: comparisonRange(mode, range) };
}
