import { describe, expect, it } from "vitest";

import {
  calendarLastYear,
  comparisonRange,
  dayInRange,
  daysInRange,
  isComparisonMode,
  mondayOf,
  previousPeriod,
  rangeForPreset,
  rangeToInstants,
  shiftDay,
  toReportDay,
  weekdayAlignedLastYear,
} from "../app/lib/analytics-periods";

describe("toReportDay — zone-parametric bucketing", () => {
  // One instant, three calendars: this is the whole reason the zone is a
  // parameter and not a constant.
  const instant = new Date("2026-07-26T03:30:00Z");

  it("buckets the same instant to different days per zone", () => {
    expect(toReportDay(instant, "Asia/Tokyo")).toBe("2026-07-26"); // 12:30
    expect(toReportDay(instant, "America/Los_Angeles")).toBe("2026-07-25"); // 20:30
    expect(toReportDay(instant, "UTC")).toBe("2026-07-26");
  });

  it("respects DST on both sides of a New York transition", () => {
    // 23:59 EST on Mar 7 vs 03:00 EDT on Mar 8 (spring forward 2026-03-08).
    expect(toReportDay(new Date("2026-03-08T04:59:00Z"), "America/New_York")).toBe("2026-03-07");
    expect(toReportDay(new Date("2026-03-08T07:00:00Z"), "America/New_York")).toBe("2026-03-08");
  });
});

describe("day arithmetic", () => {
  it("shifts across month, year and leap boundaries", () => {
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28"); // 2026 not a leap year
    expect(shiftDay("2024-03-01", -1)).toBe("2024-02-29"); // 2024 is
    expect(shiftDay("2025-12-31", 1)).toBe("2026-01-01");
  });

  it("enumerates every day of a range across a month boundary", () => {
    expect(daysInRange({ start: "2026-06-29", end: "2026-07-02" })).toEqual([
      "2026-06-29",
      "2026-06-30",
      "2026-07-01",
      "2026-07-02",
    ]);
  });

  it("bounds dayInRange inclusively", () => {
    const range = { start: "2026-07-01", end: "2026-07-31" };
    expect(dayInRange("2026-07-01", range)).toBe(true);
    expect(dayInRange("2026-07-31", range)).toBe(true);
    expect(dayInRange("2026-06-30", range)).toBe(false);
    expect(dayInRange("2026-08-01", range)).toBe(false);
  });
});

describe("comparison windows", () => {
  it("previous period shifts back by the exact window length", () => {
    expect(previousPeriod({ start: "2026-06-22", end: "2026-06-29" })).toEqual({
      start: "2026-06-14",
      end: "2026-06-21",
    });
  });

  it("calendar last year keeps the dates and clamps Feb 29", () => {
    expect(calendarLastYear({ start: "2026-05-01", end: "2026-05-31" })).toEqual({
      start: "2025-05-01",
      end: "2025-05-31",
    });
    expect(calendarLastYear({ start: "2024-02-29", end: "2024-02-29" })).toEqual({
      start: "2023-02-28",
      end: "2023-02-28",
    });
  });

  it("weekday-aligned last year shifts exactly 364 days", () => {
    const range = { start: "2026-06-22", end: "2026-06-28" }; // Mon–Sun
    const shifted = weekdayAlignedLastYear(range);
    expect(shifted).toEqual({ start: "2025-06-23", end: "2025-06-29" });
    // Both starts are Mondays — the property the 364-day shift exists for.
    expect(new Date(`${shifted.start}T12:00:00Z`).getUTCDay()).toBe(1);
  });

  it("comparisonRange dispatches every declared mode", () => {
    const range = { start: "2026-06-22", end: "2026-06-29" };
    expect(comparisonRange("previous-period", range)).toEqual(previousPeriod(range));
    expect(comparisonRange("previous-year", range)).toEqual(calendarLastYear(range));
    expect(comparisonRange("previous-year-dow", range)).toEqual(weekdayAlignedLastYear(range));
    expect(isComparisonMode("previous-period")).toBe(true);
    expect(isComparisonMode("nonsense")).toBe(false);
  });
});

describe("rangeToInstants — zone-agnostic over-widening", () => {
  it("covers local midnight in the extreme zones on both bounds", () => {
    const { startAt, endAt } = rangeToInstants({
      start: "2026-07-01",
      end: "2026-07-01",
    });
    // 00:00 on Jul 1 in UTC+14 (Kiritimati) = Jun 30 10:00Z — inside.
    expect(startAt.getTime()).toBeLessThanOrEqual(Date.parse("2026-06-30T10:00:00Z"));
    // 23:59:59.999 on Jul 1 in UTC-12 = Jul 2 11:59:59.999Z — inside.
    expect(endAt.getTime()).toBeGreaterThan(Date.parse("2026-07-02T11:59:59.999Z"));
  });
});

describe("rangeForPreset", () => {
  const today = "2026-07-15"; // a Wednesday

  it("computes each preset", () => {
    expect(rangeForPreset("today", today)).toEqual({ start: today, end: today });
    expect(rangeForPreset("yesterday", today)).toEqual({ start: "2026-07-14", end: "2026-07-14" });
    expect(rangeForPreset("last-7", today)).toEqual({ start: "2026-07-09", end: today });
    expect(rangeForPreset("last-30", today)).toEqual({ start: "2026-06-16", end: today });
    expect(rangeForPreset("wtd", today)).toEqual({ start: "2026-07-13", end: today });
    expect(rangeForPreset("mtd", today)).toEqual({ start: "2026-07-01", end: today });
    expect(rangeForPreset("qtd", today)).toEqual({ start: "2026-07-01", end: today });
    expect(rangeForPreset("ytd", today)).toEqual({ start: "2026-01-01", end: today });
  });

  it("anchors week-to-date on Monday even when today IS Sunday", () => {
    expect(rangeForPreset("wtd", "2026-07-19")).toEqual({
      start: "2026-07-13",
      end: "2026-07-19",
    });
    expect(mondayOf("2026-07-19")).toBe("2026-07-13");
  });

  it("returns null for custom and unknown presets", () => {
    expect(rangeForPreset("custom", today)).toBeNull();
    expect(rangeForPreset("fortnight", today)).toBeNull();
  });
});
