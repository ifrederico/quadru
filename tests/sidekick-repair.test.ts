import { describe, expect, it } from "vitest";

import { sidekickResultNeedsRepair } from "../app/lib/sidekick-repair";

describe("sidekickResultNeedsRepair", () => {
  it("repairs stale and incomplete source snapshots", () => {
    expect(sidekickResultNeedsRepair({ status: "stale" })).toBe(true);
    expect(sidekickResultNeedsRepair({ status: "insufficient_data" })).toBe(
      true,
    );
  });

  it("does not rebuild a complete catalog that only exceeds the sample limit", () => {
    expect(
      sidekickResultNeedsRepair({
        status: "insufficient_data",
        sample_truncated: true,
        freshness: {
          shopify: { complete: true, fresh: true },
          square: { connected: false, complete: true, fresh: true },
        },
      }),
    ).toBe(false);
  });

  it("still repairs a truncated catalog whose Shopify snapshot is stale", () => {
    expect(
      sidekickResultNeedsRepair({
        status: "insufficient_data",
        sample_truncated: true,
        freshness: {
          shopify: { complete: true, fresh: false },
          square: { connected: false, complete: true, fresh: true },
        },
      }),
    ).toBe(true);
  });

  it("still repairs a truncated catalog whose connected Square snapshot is incomplete", () => {
    expect(
      sidekickResultNeedsRepair({
        status: "insufficient_data",
        sample_truncated: true,
        freshness: {
          shopify: { complete: true, fresh: true },
          square: { connected: true, complete: false, fresh: false },
        },
      }),
    ).toBe(true);
  });

  it("repairs a truncated result when freshness metadata is missing", () => {
    expect(
      sidekickResultNeedsRepair({
        status: "insufficient_data",
        sample_truncated: true,
      }),
    ).toBe(true);
  });

  it("does not repair healthy or temporarily unavailable reads", () => {
    expect(sidekickResultNeedsRepair({ status: "ok" })).toBe(false);
    expect(
      sidekickResultNeedsRepair({ status: "temporarily_unavailable" }),
    ).toBe(false);
  });
});
