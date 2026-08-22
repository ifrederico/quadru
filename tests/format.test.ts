import { describe, expect, it } from "vitest";

import { formatRelativeTime } from "../app/lib/format";

describe("formatRelativeTime", () => {
  it("is deterministic when the loader supplies the render origin", () => {
    const eventAt = "2026-07-26T12:00:00.000Z";
    const renderOrigin = "2026-07-26T12:02:00.000Z";

    expect(formatRelativeTime(eventAt, renderOrigin)).toBe("2 minutes ago");
    expect(formatRelativeTime(eventAt, renderOrigin)).toBe("2 minutes ago");
  });

  it("accepts Date and epoch origins", () => {
    const eventAt = "2026-07-26T12:00:00.000Z";

    expect(
      formatRelativeTime(eventAt, new Date("2026-07-26T13:00:00.000Z")),
    ).toBe("1 hour ago");
    expect(
      formatRelativeTime(eventAt, Date.parse("2026-07-27T12:00:00.000Z")),
    ).toBe("1 day ago");
  });
});
