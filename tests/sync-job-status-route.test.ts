import type { LoaderFunctionArgs } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({ session: { shop: "shop-a.myshopify.com" } })),
  },
}));

import prisma from "../app/db.server";
import { loader } from "../app/routes/app.sync-job.status";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

function get(url: string): LoaderFunctionArgs {
  return {
    request: new Request(url),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

describe("app/sync-job/status loader", () => {
  it("scopes the lookup by the authenticated shop, not by job id alone", async () => {
    db.syncJob.findFirst.mockResolvedValue({
      id: "job-1",
      type: "RECONCILE_INVENTORY",
      status: "PROCESSING",
      attempts: 1,
      progressDone: 2,
      progressTotal: 4,
      progressCursor: null,
      progressMessage: "Syncing 2 of 4 products…",
      lastError: null,
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: null,
    });

    const result = await loader(
      get("https://example-app.myshopify.io/app/sync-job/status?jobId=job-1"),
    );

    expect(db.syncJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "job-1", shop: SHOP } }),
    );
    expect(result.job).toMatchObject({
      id: "job-1",
      status: "PROCESSING",
      active: true,
      done: 2,
      total: 4,
      percent: 50,
    });
  });

  it("returns nothing (and reads nothing) without a job id", async () => {
    const result = await loader(
      get("https://example-app.myshopify.io/app/sync-job/status"),
    );

    expect(result).toEqual({ job: null });
    expect(db.syncJob.findFirst).not.toHaveBeenCalled();
  });

  it("returns null for a job id that belongs to another store", async () => {
    db.syncJob.findFirst.mockResolvedValue(null);

    const result = await loader(
      get("https://example-app.myshopify.io/app/sync-job/status?jobId=someone-elses"),
    );

    expect(result).toEqual({ job: null });
  });
});
