import { afterEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { trackCatalogHistory } from "../app/.server/catalog-history";

const db = prisma as unknown as PrismaMock;

afterEach(() => {
  vi.useRealTimers();
});

function freezeAt(iso: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(iso));
}

describe("trackCatalogHistory", () => {
  it("upserts today's counts and prunes stale rows", async () => {
    freezeAt("2026-07-11T12:00:00Z");

    await trackCatalogHistory("shop-a", { all: 5 }, { seedBaseline: true });

    expect(db.catalogCountsDay.upsert).toHaveBeenCalledWith({
      where: { shop_day: { shop: "shop-a", day: "2026-07-11" } },
      create: { shop: "shop-a", day: "2026-07-11", counts: { all: 5 } },
      update: { counts: { all: 5 } },
    });
    expect(db.catalogCountsDay.deleteMany).toHaveBeenCalledWith({
      where: { shop: "shop-a", day: { lt: "2026-05-27" } },
    });
  });

  it("picks the most recent day on or before each range's start", async () => {
    freezeAt("2026-07-11T12:00:00Z");
    db.catalogCountsDay.findMany.mockResolvedValueOnce([
      { shop: "shop-a", day: "2026-07-10", counts: { all: 5 } },
      { shop: "shop-a", day: "2026-07-02", counts: { all: 3 } },
      { shop: "shop-a", day: "2026-06-01", counts: { all: 1 } },
    ]);

    const baselines = await trackCatalogHistory("shop-a", { all: 6 }, { seedBaseline: true });

    expect(baselines).toEqual({
      today: { all: 5 }, // yesterday exactly
      last7: { all: 3 }, // most recent on or before 2026-07-04
      last30: { all: 1 }, // most recent on or before 2026-06-11
    });
  });

  it("falls back to the oldest recorded day on young installs", async () => {
    freezeAt("2026-07-11T12:00:00Z");
    db.catalogCountsDay.findMany.mockResolvedValueOnce([
      { shop: "shop-a", day: "2026-07-09", counts: { all: 4 } },
    ]);

    const baselines = await trackCatalogHistory("shop-a", { all: 6 }, { seedBaseline: true });

    expect(baselines).toEqual({
      today: { all: 4 },
      last7: { all: 4 },
      last30: { all: 4 },
    });
  });

  it("seeds yesterday from the first counts seen so trends work on day one", async () => {
    freezeAt("2026-07-11T12:00:00Z");

    const baselines = await trackCatalogHistory("shop-a", { all: 6 }, { seedBaseline: true });

    // Create-only upsert: a later call must not move the frozen baseline.
    expect(db.catalogCountsDay.upsert).toHaveBeenCalledWith({
      where: { shop_day: { shop: "shop-a", day: "2026-07-10" } },
      create: { shop: "shop-a", day: "2026-07-10", counts: { all: 6 } },
      update: {},
    });
    expect(baselines).toEqual({
      today: { all: 6 },
      last7: { all: 6 },
      last30: { all: 6 },
    });
  });

  it("keeps baselines null while seeding is held off (initial sync running)", async () => {
    freezeAt("2026-07-11T12:00:00Z");

    const baselines = await trackCatalogHistory(
      "shop-a",
      { all: 6 },
      { seedBaseline: false },
    );

    expect(db.catalogCountsDay.upsert).toHaveBeenCalledTimes(1); // today only
    expect(baselines).toEqual({ today: null, last7: null, last30: null });
  });
});
