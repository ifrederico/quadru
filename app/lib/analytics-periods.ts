// Date handling for the Analytics page. Two rules:
// 1. Days are bucketed in the SHOP'S reporting timezone (an IANA zone passed
//    in by the caller — never hard-coded), stored as "YYYY-MM-DD" strings so
//    lexicographic order is chronological.
// 2. Comparison windows are pure calendar math over those strings:
//    previous-period shifts by the window length, previous-year keeps the
//    calendar dates (Feb 29 clamps), previous-year-dow shifts exactly 364
//    days so Mon..Sun lines up with Mon..Sun (Shopify's
//    "previous_year_match_day_of_week").
//
// Pure date math only — imported by both the server aggregation and the
// client pickers, so nothing here may touch process.env, Prisma, or any
// server-only module.

// One Intl formatter per zone: they are expensive to construct and the app
// only ever sees a handful of zones.
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function dayFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = dayFormatters.get(zone);
  if (!formatter) {
    // en-CA formats as YYYY-MM-DD.
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(zone, formatter);
  }
  return formatter;
}

// Instant -> "YYYY-MM-DD" in the given reporting zone.
export function toReportDay(instant: Date, zone: string): string {
  return dayFormatter(zone).format(instant);
}

export interface DayRange {
  // Inclusive "YYYY-MM-DD" bounds in report-local time.
  start: string;
  end: string;
}

function parseDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  // Noon UTC keeps the calendar date stable under any ±13h zone offset.
  return new Date(Date.UTC(y, m - 1, d, 12));
}

export function shiftDay(day: string, days: number): string {
  const date = parseDay(day);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Every day of the range, in order. Ranges here are at most a few years;
// callers seed zero-valued buckets from this so a quiet day still plots.
export function daysInRange(range: DayRange): string[] {
  const days: string[] = [];
  for (let day = range.start; day <= range.end; day = shiftDay(day, 1)) {
    days.push(day);
  }
  return days;
}

/** (ty − ly) / |ly|, or null when the comparison value is 0 — the one
 *  delta formula behind every ↑/↓ badge, server aggregates and client
 *  cards alike. Signed inputs work: −34 vs −260 is a +87% move toward
 *  zero, which is how the breakdown reads a shrinking discount. */
export function percentChange(ty: number, ly: number): number | null {
  if (ly === 0) return null;
  return (ty - ly) / Math.abs(ly);
}

export function weekdayAlignedLastYear(range: DayRange): DayRange {
  return { start: shiftDay(range.start, -364), end: shiftDay(range.end, -364) };
}

// Same calendar dates one year earlier ("May 2026 vs May 2025"). Feb 29
// clamps to Feb 28.
export function calendarLastYear(range: DayRange): DayRange {
  const shift = (day: string): string => {
    const [y, m, d] = day.split("-").map(Number);
    const lastDay = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
    return `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
  };
  return { start: shift(range.start), end: shift(range.end) };
}

// The immediately preceding window of the same length ("Previous period"):
// Jun 22–29 (8 days) → Jun 14–21.
export function previousPeriod(range: DayRange): DayRange {
  const days =
    (parseDay(range.end).getTime() - parseDay(range.start).getTime()) /
      86_400_000 +
    1;
  return {
    start: shiftDay(range.start, -days),
    end: shiftDay(range.end, -days),
  };
}

// ---- Comparison modes (the "compare to" control) ----

export type ComparisonMode =
  "previous-period" | "previous-year" | "previous-year-dow";

export const COMPARISON_OPTIONS: { value: ComparisonMode; label: string }[] = [
  { value: "previous-period", label: "Previous period" },
  { value: "previous-year", label: "Previous year" },
  { value: "previous-year-dow", label: "Previous year (match day of week)" },
];

export const DEFAULT_COMPARISON: ComparisonMode = "previous-period";

/** What the comparison picker can hold: a derived mode, or an explicit
 *  merchant-picked window (carried in compareStart/compareEnd params). */
export type ComparisonChoice = ComparisonMode | "custom";

export function isComparisonMode(value: string): value is ComparisonMode {
  return COMPARISON_OPTIONS.some((option) => option.value === value);
}

export function comparisonRange(
  mode: ComparisonMode,
  range: DayRange,
): DayRange {
  switch (mode) {
    case "previous-period":
      return previousPeriod(range);
    case "previous-year":
      return calendarLastYear(range);
    case "previous-year-dow":
      return weekdayAlignedLastYear(range);
  }
}

// "Jun 22, 2026" — trigger labels on the date controls. The day string is
// already report-local, so it renders pinned to UTC on purpose: any other
// zone here could shift the displayed calendar date.
export function formatDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

// The UTC instants that cover the local-day range in ANY IANA zone (for
// provider API date filters). Real-world offsets span UTC-12..UTC+14, so the
// start bound widens 14h earlier and the end bound 12h later than the naive
// UTC midnights; rows are then re-bucketed precisely with toReportDay, so
// the filter being wide only over-fetches — it can never drop a row or
// misdate one, and DST needs no special case.
export function rangeToInstants(range: DayRange): {
  startAt: Date;
  endAt: Date;
} {
  const start = parseDay(range.start);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCHours(start.getUTCHours() - 14);
  const end = parseDay(range.end);
  end.setUTCDate(end.getUTCDate() + 1);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCHours(end.getUTCHours() + 12);
  return { startAt: start, endAt: end };
}

export function dayInRange(day: string, range: DayRange): boolean {
  return day >= range.start && day <= range.end;
}

// ---- Period presets (the date-picker sidebar quick picks) ----

export interface PeriodPresetDef {
  value: string;
  label: string;
}

// Grouped as rendered in the picker sidebar (a divider between groups).
export const PERIOD_PRESET_GROUPS: PeriodPresetDef[][] = [
  [
    { value: "today", label: "Today" },
    { value: "yesterday", label: "Yesterday" },
  ],
  [
    { value: "last-7", label: "Last 7 days" },
    { value: "last-30", label: "Last 30 days" },
  ],
  [
    { value: "wtd", label: "Week to date" },
    { value: "mtd", label: "Month to date" },
    { value: "qtd", label: "Quarter to date" },
    { value: "ytd", label: "Year to date" },
  ],
];

export const DEFAULT_PRESET = "last-30";

export function presetLabel(preset: string): string | null {
  for (const group of PERIOD_PRESET_GROUPS) {
    for (const def of group) {
      if (def.value === preset) return def.label;
    }
  }
  return null;
}

// Monday of the week containing `day` (week-to-date weeks are Mon–Sun).
export function mondayOf(day: string): string {
  const dayOfWeek = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0=Sun
  return shiftDay(day, -((dayOfWeek + 6) % 7));
}

// Range for a quick-pick preset relative to `today` (report-local).
// Rolling presets INCLUDE today, matching the admin's own analytics.
// Returns null for "custom" or unknown presets.
export function rangeForPreset(preset: string, today: string): DayRange | null {
  switch (preset) {
    case "today":
      return { start: today, end: today };
    case "yesterday": {
      const yesterday = shiftDay(today, -1);
      return { start: yesterday, end: yesterday };
    }
    case "last-7":
      return { start: shiftDay(today, -6), end: today };
    case "last-30":
      return { start: shiftDay(today, -29), end: today };
    case "wtd":
      return { start: mondayOf(today), end: today };
    case "mtd":
      return { start: `${today.slice(0, 7)}-01`, end: today };
    case "qtd": {
      const month = Number(today.slice(5, 7));
      const quarterStartMonth = month - ((month - 1) % 3);
      return {
        start: `${today.slice(0, 4)}-${String(quarterStartMonth).padStart(2, "0")}-01`,
        end: today,
      };
    }
    case "ytd":
      return { start: `${today.slice(0, 4)}-01-01`, end: today };
    default:
      return null;
  }
}
