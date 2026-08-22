import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { enqueueAnalyticsIngest } = vi.hoisted(() => ({
  enqueueAnalyticsIngest: vi.fn(async () => ({
    job: { id: "job-1", status: "PENDING" },
    isDuplicate: false,
    blockedByActive: false,
    blockedByFailureCooldown: false,
  })),
}));

vi.mock("../app/.server/analytics/ingest-job", () => ({
  enqueueAnalyticsIngest,
}));
vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({
      admin: { graphql: vi.fn() },
      session: { shop: SHOP },
    })),
  },
  unauthenticated: { admin: vi.fn() },
}));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: vi.fn() }));
vi.mock("../app/.server/analytics/report-zone", () => ({
  FALLBACK_REPORT_ZONE: { zone: "UTC", currency: "USD" },
  getReportZone: vi.fn(async () => ({ zone: "UTC", currency: "USD" })),
}));

import prisma from "../app/db.server";
import {
  action as analyticsAction,
  shouldRevalidate as analyticsShouldRevalidate,
} from "../app/routes/app.analytics";
import { action as settingsAction } from "../app/routes/app.analytics_.settings";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

beforeEach(() => {
  db.shopSettings.createMany.mockClear();
  db.shopSettings.updateMany.mockReset();
  db.shopSettings.updateMany.mockResolvedValue({ count: 1 });
});

function post(path: string, fields: Record<string, string>) {
  return {
    request: new Request(`https://app.example.com${path}`, {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
    params: {},
    context: {},
  } as never;
}

describe("app.analytics_.settings action — link-type", () => {
  it("answers an unfinished pair in the row instead of touching the database", async () => {
    const result = await settingsAction(
      post("/app/analytics/settings", {
        intent: "link-type",
        shopifyProductType: "",
        squareCategoryId: "",
      }),
    );

    expect(result).toEqual({
      typeLinkError: expect.stringContaining("Choose one Shopify type"),
    });
    expect(db.squareCategory.findUnique).not.toHaveBeenCalled();
    expect(db.analyticsCategoryLink.upsert).not.toHaveBeenCalled();
  });

  it("rejects a Square category this shop doesn't have", async () => {
    db.squareCategory.findUnique.mockResolvedValue(null);

    const result = await settingsAction(
      post("/app/analytics/settings", {
        intent: "link-type",
        shopifyProductType: "Loose Leaf Tea",
        squareCategoryId: "NOPE",
      }),
    );

    expect(result).toEqual({
      typeLinkError: expect.stringContaining(
        "no longer on this Square account",
      ),
    });
    expect(db.analyticsCategoryLink.upsert).not.toHaveBeenCalled();
  });

  it("upserts a valid pair scoped to the shop", async () => {
    db.squareCategory.findUnique.mockResolvedValue({
      squareCategoryId: "CAT1",
    });

    const result = await settingsAction(
      post("/app/analytics/settings", {
        intent: "link-type",
        shopifyProductType: "Loose Leaf Tea",
        squareCategoryId: "CAT1",
      }),
    );

    expect(result).toEqual({
      linked: {
        shopifyProductType: "Loose Leaf Tea",
        squareCategoryId: "CAT1",
      },
    });
    const upsert = db.analyticsCategoryLink.upsert.mock.calls[0][0];
    expect(upsert.where).toEqual({
      shop_shopifyProductType: {
        shop: SHOP,
        shopifyProductType: "Loose Leaf Tea",
      },
    });
    expect(upsert.update).toEqual({ squareCategoryId: "CAT1" });
  });
});

describe("app.analytics_.settings action — unlink-type", () => {
  it("unlinks by type, shop-scoped", async () => {
    const result = await settingsAction(
      post("/app/analytics/settings", {
        intent: "unlink-type",
        shopifyProductType: "Teaware",
      }),
    );

    expect(result).toEqual({ unlinked: { shopifyProductType: "Teaware" } });
    expect(db.analyticsCategoryLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, shopifyProductType: "Teaware" },
    });
  });

  it("returns an in-row error for unknown intents", async () => {
    const result = await settingsAction(
      post("/app/analytics/settings", { intent: "explode" }),
    );
    expect(result).toEqual({ typeLinkError: "Unknown action." });
  });
});

describe("app.analytics action — refresh", () => {
  it("enqueues an ingest on refresh and reports duplicates honestly", async () => {
    enqueueAnalyticsIngest.mockResolvedValueOnce({
      job: { id: "job-1", status: "PENDING" },
      isDuplicate: true,
      blockedByActive: true,
      blockedByFailureCooldown: false,
    } as never);

    const result = await analyticsAction(
      post("/app/analytics", { intent: "refresh" }),
    );

    expect(enqueueAnalyticsIngest).toHaveBeenCalledWith(SHOP);
    expect(result).toEqual({ refreshStarted: true, alreadyRunning: true });
  });

  it("answers an unknown intent as not-started rather than an error", async () => {
    const result = await analyticsAction(
      post("/app/analytics", { intent: "explode" }),
    );
    expect(result).toEqual({ refreshStarted: false, alreadyRunning: false });
  });
});

describe("app.analytics action — range preference", () => {
  const selectedAt = "2026-08-03T04:30:00.000Z";

  it("saves a preset without custom bounds", async () => {
    const result = await analyticsAction(
      post("/app/analytics", {
        intent: "save-range-preference",
        preset: "yesterday",
        selectedAt,
        start: "",
        end: "",
      }),
    );

    expect(result).toEqual({ rangePreferenceSaved: true });
    expect(db.shopSettings.createMany).toHaveBeenCalledWith({
      data: [{ shop: SHOP }],
      skipDuplicates: true,
    });
    expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        OR: [
          { analyticsRangeSelectedAt: null },
          { analyticsRangeSelectedAt: { lt: new Date(selectedAt) } },
        ],
      },
      data: {
        analyticsRangePreset: "yesterday",
        analyticsRangeStart: null,
        analyticsRangeEnd: null,
        analyticsRangeSelectedAt: new Date(selectedAt),
      },
    });
  });

  it("normalizes and saves custom bounds", async () => {
    const result = await analyticsAction(
      post("/app/analytics", {
        intent: "save-range-preference",
        preset: "custom",
        selectedAt,
        start: "2026-07-10",
        end: "2026-07-01",
      }),
    );

    expect(result).toEqual({ rangePreferenceSaved: true });
    expect(db.shopSettings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          analyticsRangePreset: "custom",
          analyticsRangeStart: "2026-07-01",
          analyticsRangeEnd: "2026-07-10",
        }),
      }),
    );
  });

  it("does not save an invalid selection", async () => {
    const result = await analyticsAction(
      post("/app/analytics", {
        intent: "save-range-preference",
        preset: "unknown",
        selectedAt,
      }),
    );

    expect(result).toEqual({ rangePreferenceSaved: false });
    expect(db.shopSettings.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a stale save instead of replacing the newer choice", async () => {
    db.shopSettings.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await analyticsAction(
      post("/app/analytics", {
        intent: "save-range-preference",
        preset: "today",
        selectedAt,
      }),
    );

    expect(result).toEqual({ rangePreferenceSaved: false });
    expect(db.shopSettings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { analyticsRangeSelectedAt: { lt: new Date(selectedAt) } },
          ]),
        }),
      }),
    );
  });

  it("keeps the page working when the preference write fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    db.$transaction.mockRejectedValueOnce(new Error("database unavailable"));

    const result = await analyticsAction(
      post("/app/analytics", {
        intent: "save-range-preference",
        preset: "today",
        selectedAt,
      }),
    );

    expect(result).toEqual({ rangePreferenceSaved: false });
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("Failed to save analytics range"),
      expect.any(Error),
    );
    warning.mockRestore();
  });

  it("does not revalidate the loader after a preference write", () => {
    expect(
      analyticsShouldRevalidate({
        formData: new FormData(),
        defaultShouldRevalidate: true,
      } as never),
    ).toBe(true);

    const formData = new FormData();
    formData.set("intent", "save-range-preference");
    expect(
      analyticsShouldRevalidate({
        formData,
        defaultShouldRevalidate: true,
      } as never),
    ).toBe(false);
  });
});
