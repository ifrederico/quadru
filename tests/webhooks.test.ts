import { createHmac } from "node:crypto";
import { Prisma, type ShopInstallation, type SquareConnection } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

// The lifecycle routes verify the delivery themselves (see
// app/.server/shopify/webhook-signature.ts), so the tests have to sign like
// Shopify does — with the same app secret tests/setup.ts puts in the
// environment before any module is imported.
const WEBHOOK_SECRET = process.env.SHOPIFY_API_SECRET as string;

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: vi.fn() },
}));

vi.mock("../app/.server/square/oauth", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/oauth")>();
  return { ...actual, revokeAccess: vi.fn(async () => {}) };
});

import prisma from "../app/db.server";
import { authenticate } from "../app/shopify.server";
import { revokeAccess } from "../app/.server/square/oauth";
import {
  shouldSkipTeardown,
  teardownShop,
} from "../app/.server/teardown.server";
import { action as customerRedactAction } from "../app/routes/webhooks.customer_redact";
import { action as shopRedactAction } from "../app/routes/webhooks.shop_redact";
import { action as appUninstalledAction } from "../app/routes/webhooks.app.uninstalled";
import { makeSquareConnection } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;
const revokeAccessMock = vi.mocked(revokeAccess);
const authenticateWebhookMock = vi.mocked(authenticate.webhook);

const SHOP = "shop-a.myshopify.com";

function makeConnection(
  overrides: Partial<SquareConnection> = {},
): SquareConnection {
  return makeSquareConnection(SHOP, { id: "conn-1", scopes: "ITEMS_READ", ...overrides });
}

function makeInstallation(
  overrides: Partial<ShopInstallation> = {},
): ShopInstallation {
  return {
    shop: SHOP,
    generation: 1,
    installedAt: new Date("2026-01-01T00:00:00.000Z"),
    uninstalledAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  } satisfies ShopInstallation;
}

function actionArgs(headers: Record<string, string> = {}): ActionFunctionArgs {
  const request = new Request("https://example.com/webhooks", {
    method: "POST",
    headers,
  });
  return { request, params: {}, context: {} } as unknown as ActionFunctionArgs;
}

/** A delivery signed exactly as Shopify signs one: base64 HMAC-SHA256 over the
 *  raw body, keyed by the app secret. */
function signedActionArgs(
  topic: string,
  body: string,
  headers: Record<string, string> = {},
): ActionFunctionArgs {
  const hmac = createHmac("sha256", WEBHOOK_SECRET)
    .update(body, "utf8")
    .digest("base64");
  const request = new Request("https://example.com/webhooks", {
    method: "POST",
    body,
    headers: {
      "x-shopify-hmac-sha256": hmac,
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": SHOP,
      "x-shopify-webhook-id": "delivery-1",
      ...headers,
    },
  });
  return { request, params: {}, context: {} } as unknown as ActionFunctionArgs;
}

// A genuine first uninstall: the app was installed (uninstalledAt null) BEFORE
// this delivery was triggered.
const UNINSTALL_NOW = {
  reason: "uninstall" as const,
  triggeredAt: new Date("2026-06-01T00:00:00.000Z"),
};

// Every deleteMany mock the shop-scoped teardown touches, so "no prisma
// model was touched" can be asserted in one place.
function allDeleteManyMocks() {
  return [
    db.refreshLock.deleteMany,
    db.refreshLog.deleteMany,
    db.squareVariation.deleteMany,
    db.squareItem.deleteMany,
    db.squareCategory.deleteMany,
    db.squareLocation.deleteMany,
    db.squareConnection.deleteMany,
    db.shopSettings.deleteMany,
    db.complianceDataRequest.deleteMany,
    db.sidekickStage.deleteMany,
    db.session.deleteMany,
  ];
}

// What teardown is expected to issue against each model, in order. Most are a
// single shop-scoped delete; the two exceptions are load-bearing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function expectedDeleteCalls(mock: any) {
  if (mock === db.complianceDataRequest.deleteMany) {
    // OPEN cases outlive the uninstall — the 30-day obligation is not cancelled.
    return [{ where: { shop: SHOP, status: "FULFILLED" } }];
  }
  if (mock === db.sidekickStage.deleteMany) {
    // Twice by design: cacheDeletes drops the Square staging rows (shared with
    // disconnect), then the uninstall list drops every remaining generation.
    return [
      { where: { shop: SHOP, source: "SQUARE" } },
      { where: { shop: SHOP } },
    ];
  }
  return [{ where: { shop: SHOP } }];
}

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeConnection());
  // Default: a live installation that began before any teardown trigger, so a
  // genuine uninstall/redact proceeds unless a test says otherwise.
  db.shopInstallation.findUnique.mockResolvedValue(makeInstallation());
});

describe("shouldSkipTeardown", () => {
  it("proceeds when there is no installation record at all", () => {
    expect(shouldSkipTeardown(null, UNINSTALL_NOW)).toBe(false);
    expect(
      shouldSkipTeardown(null, { reason: "redact", triggeredAt: new Date() }),
    ).toBe(false);
  });

  it("redact: SKIPS a provable reinstall even when triggeredAt is AFTER installedAt (48h-delayed job semantics)", () => {
    // The critical V9.1 fix: a surviving uninstall tombstone (uninstalledAt set,
    // installedAt later) proves the reinstall on its own. The shop/redact job
    // fires ~48h after the uninstall, so its triggeredAt can post-date the
    // reinstall — the OLD triggeredAt-based rule (installedAt > triggeredAt)
    // would have WIPED this within-window reinstall. The header MUST be ignored.
    expect(
      shouldSkipTeardown(
        makeInstallation({
          uninstalledAt: new Date("2026-06-01T00:00:00.000Z"),
          installedAt: new Date("2026-06-02T00:00:00.000Z"),
        }),
        {
          reason: "redact",
          // AFTER installedAt — the uninstall+48h job-generation time.
          triggeredAt: new Date("2026-06-03T00:00:00.000Z"),
        },
      ),
    ).toBe(true);
  });

  it("redact: SKIPS a provable reinstall when triggeredAt is BEFORE installedAt too", () => {
    // Same surviving-tombstone proof; the decision does not depend on the header
    // direction at all.
    expect(
      shouldSkipTeardown(
        makeInstallation({
          uninstalledAt: new Date("2026-06-01T00:00:00.000Z"),
          installedAt: new Date("2026-06-02T00:00:00.000Z"),
        }),
        {
          reason: "redact",
          triggeredAt: new Date("2026-06-01T12:00:00.000Z"),
        },
      ),
    ).toBe(true);
  });

  it("redact: WIPES a live install with uninstalledAt null — a missed app/uninstalled", () => {
    // Finding 1: with no surviving tombstone there is no proof of a reinstall.
    // A genuinely-uninstalled shop whose app/uninstalled never landed would keep
    // PII forever; GDPR fails toward wiping regardless of triggeredAt.
    expect(
      shouldSkipTeardown(
        makeInstallation({
          uninstalledAt: null,
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
        {
          reason: "redact",
          triggeredAt: new Date("2026-06-01T00:00:00.000Z"),
        },
      ),
    ).toBe(false);
  });

  it("redact: WIPES a live install with uninstalledAt null when the trigger timestamp is missing too", () => {
    expect(
      shouldSkipTeardown(makeInstallation({ uninstalledAt: null }), {
        reason: "redact",
        triggeredAt: null,
      }),
    ).toBe(false);
  });

  it("redact: proceeds on a currently-uninstalled row (installedAt <= uninstalledAt)", () => {
    // Not live → genuinely gone → wipe. Header irrelevant.
    expect(
      shouldSkipTeardown(
        makeInstallation({
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
          uninstalledAt: new Date("2026-05-01T00:00:00.000Z"),
        }),
        { reason: "redact", triggeredAt: new Date("2026-05-03T00:00:00.000Z") },
      ),
    ).toBe(false);
  });

  it("uninstall: proceeds on a currently-uninstalled row (installedAt <= uninstalledAt)", () => {
    expect(
      shouldSkipTeardown(
        makeInstallation({
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
          uninstalledAt: new Date("2026-05-01T00:00:00.000Z"),
        }),
        UNINSTALL_NOW,
      ),
    ).toBe(false);
  });

  it("uninstall: skips a retry that arrives after a reinstall (installedAt > triggeredAt)", () => {
    // A surviving tombstone plus advanced installedAt; the uninstall path leans
    // on the header (not the tombstone) and still recognizes the stale retry.
    expect(
      shouldSkipTeardown(
        makeInstallation({
          uninstalledAt: new Date("2026-06-01T00:00:00.000Z"),
          installedAt: new Date("2026-06-02T00:00:00.000Z"),
        }),
        { reason: "uninstall", triggeredAt: new Date("2026-06-01T00:00:00.000Z") },
      ),
    ).toBe(true);
  });

  it("uninstall: proceeds on a genuine first uninstall with a header (installedAt <= triggeredAt)", () => {
    expect(
      shouldSkipTeardown(
        makeInstallation({
          uninstalledAt: null,
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
        UNINSTALL_NOW,
      ),
    ).toBe(false);
  });

  it("uninstall: PRESERVES a live install when the trigger timestamp is missing (fail-safe, defer to redact)", () => {
    // Finding 2: a retry with no trigger time cannot be proven stale, and
    // destroying a proven-live installation is irreversible. shop/redact
    // backstops the GDPR wipe ~48h later.
    expect(
      shouldSkipTeardown(makeInstallation({ uninstalledAt: null }), {
        reason: "uninstall",
        triggeredAt: null,
      }),
    ).toBe(true);
  });
});

describe("teardownShop", () => {
  it("deletes every model scoped to `where: { shop }` — never a bare deleteMany({})", async () => {
    await teardownShop(SHOP, UNINSTALL_NOW);

    for (const mock of allDeleteManyMocks()) {
      // Pins the call COUNT and ORDER as well as the args, so a model that
      // silently gains (or loses) a delete shows up here.
      expect(
        mock.mock.calls.map(([args]: [unknown]) => args),
      ).toEqual(expectedDeleteCalls(mock));
    }
  });

  it("calls revokeAccess with the connection's merchantId before deleting the connection", async () => {
    const order: string[] = [];
    revokeAccessMock.mockImplementation(async () => {
      order.push("revoke");
    });
    db.squareConnection.deleteMany.mockImplementation(async () => {
      order.push("deleteMany:squareConnection");
      return { count: 1 };
    });

    await teardownShop(SHOP, UNINSTALL_NOW);

    // The uninstall/redact teardown revokes on the tight webhook budget: the
    // route still has to ack, and revoking is best effort (P2-9.2).
    expect(revokeAccessMock).toHaveBeenCalledWith("merchant-1", {
      surface: "WEBHOOK",
    });
    expect(order).toEqual(["revoke", "deleteMany:squareConnection"]);
  });

  it("still deletes local rows when revokeAccess rejects", async () => {
    revokeAccessMock.mockRejectedValue(
      new Error("Square revoke failed (500): oops"),
    );

    await expect(teardownShop(SHOP, UNINSTALL_NOW)).resolves.toEqual({
      tornDown: true,
    });

    expect(db.squareConnection.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.session.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("skips revokeAccess entirely when there is no Square connection", async () => {
    db.squareConnection.findUnique.mockResolvedValue(null);

    await teardownShop(SHOP, UNINSTALL_NOW);

    expect(revokeAccessMock).not.toHaveBeenCalled();
    // Local rows are still wiped (idempotent even with nothing to clean up).
    expect(db.session.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("genuine uninstall upserts the installation tombstone for legacy shops too", async () => {
    await teardownShop(SHOP, UNINSTALL_NOW);

    expect(db.shopInstallation.upsert).toHaveBeenCalledTimes(1);
    const call = db.shopInstallation.upsert.mock.calls[0][0];
    expect(call.where).toEqual({ shop: SHOP });
    expect(call.create.shop).toBe(SHOP);
    expect(call.create.installedAt).toBeInstanceOf(Date);
    expect(call.create.uninstalledAt).toBe(call.create.installedAt);
    expect(call.update.uninstalledAt).toBeInstanceOf(Date);
    expect(db.shopInstallation.deleteMany).not.toHaveBeenCalled();
  });

  it("genuine redact wipes local rows AND the installation record", async () => {
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: new Date("2026-05-01T00:00:00.000Z") }),
    );

    const result = await teardownShop(SHOP, {
      reason: "redact",
      triggeredAt: new Date("2026-05-03T00:00:00.000Z"),
    });

    expect(result).toEqual({ tornDown: true });
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    expect(db.shopInstallation.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.shopInstallation.upsert).not.toHaveBeenCalled();
  });

  it("uninstall retry after a reinstall wipes NOTHING and reports tornDown:false", async () => {
    // The live installation began AFTER this (stale) uninstall was triggered.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ installedAt: new Date("2026-06-02T00:00:00.000Z") }),
    );

    const result = await teardownShop(SHOP, {
      reason: "uninstall",
      triggeredAt: new Date("2026-06-01T00:00:00.000Z"),
    });

    expect(result).toEqual({ tornDown: false });
    expect(revokeAccessMock).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
    // The stale delivery is still recorded as uninstall evidence, guarded so
    // the stored timestamp only ever moves forward.
    expect(db.shopInstallation.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        OR: [
          { uninstalledAt: null },
          {
            uninstalledAt: {
              lt: new Date("2026-06-01T00:00:00.000Z"),
            },
          },
        ],
      },
      data: {
        uninstalledAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    });
    expect(db.shopInstallation.deleteMany).not.toHaveBeenCalled();
  });

  it("a stale uninstall tombstone protects the reinstall from its delayed redact", async () => {
    const installedAt = new Date("2026-06-02T00:00:00.000Z");
    const priorUninstallAt = new Date("2026-06-01T00:00:00.000Z");
    db.shopInstallation.findUnique
      .mockResolvedValueOnce(
        makeInstallation({ installedAt, uninstalledAt: null }),
      )
      .mockResolvedValueOnce(
        makeInstallation({
          installedAt,
          uninstalledAt: priorUninstallAt,
        }),
      );

    await expect(
      teardownShop(SHOP, {
        reason: "uninstall",
        triggeredAt: priorUninstallAt,
      }),
    ).resolves.toEqual({ tornDown: false });
    await expect(
      teardownShop(SHOP, {
        reason: "redact",
        triggeredAt: new Date("2026-06-03T00:00:00.000Z"),
      }),
    ).resolves.toEqual({ tornDown: false });

    expect(db.session.deleteMany).not.toHaveBeenCalled();
    expect(db.shopInstallation.deleteMany).not.toHaveBeenCalled();
  });

  it("delayed redact after a provable reinstall wipes NOTHING and reports tornDown:false", async () => {
    // Reinstalled: the prior uninstall's tombstone SURVIVES (recordShopInstallation
    // no longer clears it) and installedAt is advanced past it — that surviving
    // tombstone is the positive proof of a reinstall. The redact's triggeredAt is
    // AFTER installedAt (48h-delayed job) and is deliberately ignored.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        uninstalledAt: new Date("2026-06-02T00:00:00.000Z"),
        installedAt: new Date("2026-06-04T00:00:00.000Z"),
      }),
    );

    const result = await teardownShop(SHOP, {
      reason: "redact",
      triggeredAt: new Date("2026-06-05T00:00:00.000Z"),
    });

    expect(result).toEqual({ tornDown: false });
    expect(revokeAccessMock).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("redact WIPES a live install with no provable reinstall (missed app/uninstalled) and deletes the row", async () => {
    // Finding 1: uninstalledAt never set (webhook missed), no reinstall, so
    // installedAt predates the redact trigger. Must still perform the GDPR wipe.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        uninstalledAt: null,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    );

    const result = await teardownShop(SHOP, {
      reason: "redact",
      triggeredAt: new Date("2026-06-03T00:00:00.000Z"),
    });

    expect(result).toEqual({ tornDown: true });
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    expect(db.shopInstallation.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("uninstall PRESERVES a live install when the trigger timestamp is missing, but RECORDS the delivery", async () => {
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: null }),
    );
    const before = Date.now();

    const result = await teardownShop(SHOP, {
      reason: "uninstall",
      triggeredAt: null,
    });

    expect(result).toEqual({ tornDown: false });
    expect(revokeAccessMock).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
    expect(db.shopInstallation.upsert).not.toHaveBeenCalled();
    expect(db.shopInstallation.deleteMany).not.toHaveBeenCalled();

    // Invariant half (2): nothing was destroyed, but the delivery is durable
    // evidence at RECEIPT time — which post-dates installedAt, so the row now
    // reads "not live" and the shop/redact that follows performs the wipe.
    expect(db.shopInstallation.updateMany).toHaveBeenCalledTimes(1);
    const call = db.shopInstallation.updateMany.mock.calls[0][0];
    const recorded = call.data.uninstalledAt as Date;
    expect(recorded).toBeInstanceOf(Date);
    expect(recorded.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.where).toEqual({
      shop: SHOP,
      OR: [{ uninstalledAt: null }, { uninstalledAt: { lt: recorded } }],
    });
  });

  it("finding 2: a headerless uninstall after a reinstall is backstopped by its redact", async () => {
    // Reinstall cycle: uninstalled at T1, reauthorized at T2, so the row is
    // live with a surviving T1 tombstone. A GENUINE later uninstall arrives
    // with no usable X-Shopify-Triggered-At.
    const priorUninstallAt = new Date("2026-06-01T00:00:00.000Z");
    const reinstalledAt = new Date("2026-06-02T00:00:00.000Z");
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        installedAt: reinstalledAt,
        uninstalledAt: priorUninstallAt,
      }),
    );

    await expect(
      teardownShop(SHOP, { reason: "uninstall", triggeredAt: null }),
    ).resolves.toEqual({ tornDown: false });

    // The recorded receipt time post-dates the reinstall, so the row is no
    // longer live — exactly what the delayed redact must see.
    const recorded = db.shopInstallation.updateMany.mock.calls[0][0].data
      .uninstalledAt as Date;
    expect(recorded.getTime()).toBeGreaterThan(reinstalledAt.getTime());
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        installedAt: reinstalledAt,
        uninstalledAt: recorded,
      }),
    );

    await expect(
      teardownShop(SHOP, {
        reason: "redact",
        triggeredAt: new Date("2026-06-06T00:00:00.000Z"),
      }),
    ).resolves.toEqual({ tornDown: true });

    // Full GDPR wipe, including the Square token and the installation row.
    // The uninstall/redact teardown revokes on the tight webhook budget: the
    // route still has to ack, and revoking is best effort (P2-9.2).
    expect(revokeAccessMock).toHaveBeenCalledWith("merchant-1", {
      surface: "WEBHOOK",
    });
    expect(db.session.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.squareConnection.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
    expect(db.shopInstallation.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
    });
  });

  it("finding 1: a reinstall after a preserved headerless uninstall survives its delayed redact", async () => {
    // Never tombstoned before (uninstalledAt null). The headerless uninstall is
    // preserved AND recorded; the merchant then reinstalls, moving installedAt
    // past that record. The delayed redact for that uninstall must now find
    // positive proof of the reinstall and destroy nothing.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: null }),
    );

    await expect(
      teardownShop(SHOP, { reason: "uninstall", triggeredAt: null }),
    ).resolves.toEqual({ tornDown: false });

    const recorded = db.shopInstallation.updateMany.mock.calls[0][0].data
      .uninstalledAt as Date;
    // afterAuth on reinstall: installedAt moves past the recorded uninstall,
    // uninstalledAt deliberately survives.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        installedAt: new Date(recorded.getTime() + 60_000),
        uninstalledAt: recorded,
      }),
    );

    await expect(
      teardownShop(SHOP, {
        reason: "redact",
        // 48h-delayed job time, deliberately ignored by the redact path.
        triggeredAt: new Date(recorded.getTime() + 48 * 60 * 60 * 1000),
      }),
    ).resolves.toEqual({ tornDown: false });

    expect(revokeAccessMock).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
    expect(db.shopInstallation.deleteMany).not.toHaveBeenCalled();
  });

  it("records the DELIVERY's receipt time, not the moment the worker got to it", async () => {
    // The route no longer runs teardown inline: it enqueues, and the inbox
    // worker calls this later. If the headerless skip path stamped `new Date()`
    // at PROCESSING time, a reinstall that happened between acceptance and
    // processing would be post-dated by its own uninstall evidence — the row
    // would read "not live" and the next redact would wipe a live shop.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: null }),
    );
    const receivedAt = new Date("2026-06-01T00:00:00.000Z");

    await teardownShop(SHOP, {
      reason: "uninstall",
      triggeredAt: null,
      receivedAt,
    });

    expect(db.shopInstallation.updateMany.mock.calls[0][0].data).toEqual({
      uninstalledAt: receivedAt,
    });
  });

  it("stamps the tombstone at receipt time and never rewinds it", async () => {
    // Same argument on the destructive path. The stored evidence must only ever
    // move forward, so an older delivery drained behind a newer one (a retry
    // backoff can reorder them) leaves the newer tombstone in place.
    const laterEvidence = new Date("2026-06-10T00:00:00.000Z");
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        uninstalledAt: laterEvidence,
      }),
    );

    await teardownShop(SHOP, {
      reason: "uninstall",
      triggeredAt: new Date("2026-06-02T00:00:00.000Z"),
      receivedAt: new Date("2026-06-02T00:00:01.000Z"),
    });

    expect(db.shopInstallation.upsert.mock.calls[0][0].update).toEqual({
      uninstalledAt: laterEvidence,
    });
  });

  it("uses the delivery's receipt time for the tombstone when it is the newest evidence", async () => {
    const receivedAt = new Date("2026-06-20T00:00:00.000Z");
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: new Date("2026-06-01T00:00:00.000Z") }),
    );

    await teardownShop(SHOP, {
      reason: "uninstall",
      triggeredAt: new Date("2026-06-19T00:00:00.000Z"),
      receivedAt,
    });

    expect(db.shopInstallation.upsert.mock.calls[0][0].update).toEqual({
      uninstalledAt: receivedAt,
    });
  });

  it("is idempotent: a second genuine delivery still tears down safely", async () => {
    // First delivery already tombstoned the installation.
    db.shopInstallation.findUnique.mockResolvedValue(
      makeInstallation({ uninstalledAt: new Date("2026-06-01T00:00:00.000Z") }),
    );

    // A retried app/uninstalled with no reinstall: proceeds again (all
    // deleteMany, so re-running is a harmless no-op) and does not throw.
    await expect(teardownShop(SHOP, UNINSTALL_NOW)).resolves.toEqual({
      tornDown: true,
    });
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
  });
});

// The two destructive lifecycle routes now ACCEPT the delivery and hand the
// teardown to the durable inbox worker. What these tests pin is therefore the
// acceptance contract, not the destruction (that lives in the teardownShop and
// worker suites): the delivery is durably recorded before any 2xx, the trigger
// time is carried on the row, and nothing is destroyed on the request path.
const LIFECYCLE_ROUTES = [
  { name: "webhooks.app.uninstalled", topic: "app/uninstalled", stored: "APP_UNINSTALLED", action: appUninstalledAction },
  { name: "webhooks.shop_redact", topic: "shop/redact", stored: "SHOP_REDACT", action: shopRedactAction },
] as const;

describe.each(LIFECYCLE_ROUTES)("$name", ({ topic, stored, action }) => {
  const BODY = '{"shop_domain":"shop-a.myshopify.com"}';

  it("durably records the delivery and acknowledges without tearing anything down", async () => {
    const response = await action(
      signedActionArgs(topic, BODY, {
        "x-shopify-triggered-at": "2026-06-01T00:00:00.000Z",
      }),
    );

    expect(response.status).toBe(200);
    // Keyed on X-Shopify-Webhook-Id, with the raw bytes and the trigger time
    // the install-generation guard needs, so the worker decides exactly as an
    // inline handler would have.
    expect(db.webhookInbox.create).toHaveBeenCalledTimes(1);
    expect(db.webhookInbox.create.mock.calls[0][0].data).toEqual({
      provider: "SHOPIFY",
      deliveryId: "delivery-1",
      shopOrMerchantId: SHOP,
      topic: stored,
      payload: BODY,
      sourceOccurredAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    // Nothing destructive on the request path — that is the whole point.
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("never calls authenticate.webhook, so a failed offline-token refresh cannot strand it", async () => {
    // The regression this guards: authenticate.webhook refreshes an offline
    // token that is within five minutes of expiry and throws a bare 500 when
    // the refresh fails — which on an uninstall is the LIKELY outcome, since
    // the merchant just revoked our tokens. A shop that uninstalled must never
    // be un-teardown-able because of that.
    authenticateWebhookMock.mockRejectedValue(
      new Response(undefined, { status: 500 }),
    );

    const response = await action(signedActionArgs(topic, BODY));

    expect(response.status).toBe(200);
    expect(authenticateWebhookMock).not.toHaveBeenCalled();
    expect(db.webhookInbox.create).toHaveBeenCalledTimes(1);
  });

  it("rejects a delivery with a bad HMAC and records nothing", async () => {
    const response = await action(
      signedActionArgs(topic, BODY, {
        "x-shopify-hmac-sha256": "not-the-right-signature",
      }),
    );

    expect(response.status).toBe(401);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });

  it("rejects a well-signed delivery that is missing its identity headers", async () => {
    const hmac = createHmac("sha256", WEBHOOK_SECRET)
      .update(BODY, "utf8")
      .digest("base64");
    const request = new Request("https://example.com/webhooks", {
      method: "POST",
      body: BODY,
      headers: {
        "x-shopify-hmac-sha256": hmac,
        "x-shopify-topic": topic,
        // No shop domain and no webhook id: a redelivery of the same bytes
        // cannot fix this, so it is a 400 rather than a retryable 5xx.
      },
    });

    const response = await action({
      request,
      params: {},
      context: {},
    } as unknown as ActionFunctionArgs);

    expect(response.status).toBe(400);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });

  it("does NOT acknowledge when the delivery could not be durably recorded", async () => {
    db.webhookInbox.create.mockRejectedValue(new Error("database is down"));

    const response = await action(signedActionArgs(topic, BODY));

    // Shopify retries a non-2xx eight times over four hours; losing an
    // uninstall silently would lose the GDPR wipe with it.
    expect(response.status).toBe(503);
  });

  it("acknowledges a redelivery that dedupes onto the already-accepted row", async () => {
    db.webhookInbox.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique constraint", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    db.webhookInbox.findUnique.mockResolvedValue({
      id: "row-1",
      provider: "SHOPIFY",
      deliveryId: "delivery-1",
      shopOrMerchantId: SHOP,
      topic: stored,
      payload: BODY,
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING",
      attempts: 0,
    });

    const response = await action(signedActionArgs(topic, BODY));

    expect(response.status).toBe(200);
  });
});

// The compliance route stopped being a no-op when Analytics v1 gave Quadru a
// copy of Shopify ORDER data (AnalyticsSalesLine, keyed by orderId). These
// tests pin the two obligations that creates: a customers/redact payload must
// actually erase the named orders' ledger rows, and a customers/data_request
// must persist a durable, deadline-bearing operator case before acknowledging.
// Outbound delivery remains an explicit operator action outside the webhook.
describe("webhooks.customer_redact", () => {
  function complianceArgs(topic: string, payload: unknown): ActionFunctionArgs {
    authenticateWebhookMock.mockResolvedValue({
      topic,
      shop: SHOP,
      session: null,
      payload,
    } as never);
    return actionArgs();
  }

  it("customers/redact deletes the named orders' Shopify sales lines", async () => {
    db.analyticsSalesLine.deleteMany.mockResolvedValue({ count: 3 });

    const response = await customerRedactAction(
      complianceArgs("CUSTOMERS_REDACT", {
        shop_domain: SHOP,
        customer: { id: 191167, email: "john@example.com" },
        orders_to_redact: [299938, 280263],
      }),
    );

    expect(response.status).toBe(200);
    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledTimes(1);
    const where = db.analyticsSalesLine.deleteMany.mock.calls[0][0].where;
    expect(where.shop).toBe(SHOP);
    // Square rows are a different provider's sales under a different
    // authorization; a Shopify redaction must never reach them.
    expect(where.source).toBe("SHOPIFY");
    // The ledger stores the Admin API's global id, so the numeric payload id
    // has to be mapped before it can match anything.
    expect(where.orderId.in).toContain("gid://shopify/Order/299938");
    expect(where.orderId.in).toContain("gid://shopify/Order/280263");
  });

  it("customers/redact leaves the shop-wide teardown alone", async () => {
    await customerRedactAction(
      complianceArgs("CUSTOMERS_REDACT", { orders_to_redact: [1] }),
    );

    // Erasing one customer's orders is not an uninstall: nothing shop-scoped
    // may be dropped, and no provider connection may be touched.
    expect(db.squareConnection.findUnique).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("customers/redact with no orders issues no statement at all", async () => {
    // Shopify sends this when the customer has an email but no orders. An
    // empty IN list would be a pointless round trip on a five-second budget.
    const response = await customerRedactAction(
      complianceArgs("CUSTOMERS_REDACT", {
        customer: { email: "john@example.com" },
        orders_to_redact: [],
      }),
    );

    expect(response.status).toBe(200);
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
  });

  it("customers/redact is idempotent — a redelivery repeats the same delete", async () => {
    const first = await customerRedactAction(
      complianceArgs("CUSTOMERS_REDACT", { orders_to_redact: [299938] }),
    );
    const second = await customerRedactAction(
      complianceArgs("CUSTOMERS_REDACT", { orders_to_redact: [299938] }),
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const calls = db.analyticsSalesLine.deleteMany.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toEqual(calls[1][0]);
  });

  it("customers/data_request persists an idempotent 30-day case before acknowledging", async () => {
    db.analyticsSalesLine.groupBy.mockResolvedValue([
      { orderId: "gid://shopify/Order/299938", _count: { _all: 4 } },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await customerRedactAction(
      complianceArgs("CUSTOMERS_DATA_REQUEST", {
        orders_requested: [299938],
        data_request: { id: 9999 },
        customer: { id: 191167, email: "john@example.com" },
      }),
    );

    expect(response.status).toBe(200);
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
    expect(db.complianceDataRequest.upsert).toHaveBeenCalledTimes(1);
    const opened = db.complianceDataRequest.upsert.mock.calls[0][0];
    expect(opened.where).toEqual({
      shop_shopifyRequestId: {
        shop: SHOP,
        shopifyRequestId: "9999",
      },
    });
    expect(opened.create.requestedOrderIds).toEqual(["299938"]);
    expect(opened.create.status).toBe("OPEN");
    expect(
      opened.create.dueAt.getTime() - opened.create.receivedAt.getTime(),
    ).toBe(30 * 24 * 60 * 60 * 1_000);
    // The durable row retains only the resource ids needed for disclosure,
    // never the payload's customer object or email.
    expect(JSON.stringify(opened)).not.toContain("john@example.com");
    expect(JSON.stringify(opened)).not.toContain("191167");

    expect(db.complianceDataRequest.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        shopifyRequestId: "9999",
        status: "OPEN",
      },
      data: {
        disclosureSummary: [
          { orderId: "gid://shopify/Order/299938", lineCount: 4 },
        ],
        summaryGeneratedAt: expect.any(Date),
      },
    });

    // Logs point at the durable case without copying order ids or ledger detail
    // into the log stream.
    const loggedText = warn.mock.calls.at(-1)?.[0] as string;
    const logged = JSON.parse(loggedText);
    expect(logged).toMatchObject({
      topic: "CUSTOMERS_DATA_REQUEST",
      shop: SHOP,
      action: "operator-review-required",
      shopifyRequestId: "9999",
      storedSalesLines: 4,
    });
    expect(logged.caseId).toMatch(/^mock-compliance-data-request-/);
    expect(loggedText).not.toContain("gid://shopify/Order/");
    expect(loggedText).not.toContain("john@example.com");
    warn.mockRestore();
  });

  it("acknowledges a fulfilled redelivery without restoring scrubbed request data", async () => {
    db.complianceDataRequest.upsert.mockResolvedValue({
      id: "case-fulfilled",
      shop: SHOP,
      shopifyRequestId: "9999",
      requestedOrderIds: [],
      disclosureSummary: [],
      summaryGeneratedAt: new Date("2026-07-28T01:01:00.000Z"),
      status: "FULFILLED",
      receivedAt: new Date("2026-07-28T01:00:00.000Z"),
      dueAt: new Date("2026-08-27T01:00:00.000Z"),
      completedAt: new Date("2026-07-28T02:00:00.000Z"),
      createdAt: new Date("2026-07-28T01:00:00.000Z"),
      updatedAt: new Date("2026-07-28T02:00:00.000Z"),
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await customerRedactAction(
      complianceArgs("CUSTOMERS_DATA_REQUEST", {
        orders_requested: [299938],
        data_request: { id: 9999 },
      }),
    );

    expect(response.status).toBe(200);
    expect(db.analyticsSalesLine.groupBy).not.toHaveBeenCalled();
    expect(db.complianceDataRequest.updateMany).not.toHaveBeenCalled();
    expect(db.complianceDataRequest.upsert.mock.calls[0][0].update).toEqual({});
    expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({
      action: "fulfilled-redelivery-acknowledged",
      caseId: "case-fulfilled",
    });
    log.mockRestore();
  });

  it("does not acknowledge a data request without a durable Shopify request identity", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await customerRedactAction(
      complianceArgs("CUSTOMERS_DATA_REQUEST", {
        orders_requested: [299938],
        data_request: {},
      }),
    );

    expect(response.status).toBe(503);
    expect(db.complianceDataRequest.upsert).not.toHaveBeenCalled();
    expect(db.analyticsSalesLine.groupBy).not.toHaveBeenCalled();
    expect(JSON.parse(error.mock.calls.at(-1)?.[0] as string)).toMatchObject({
      action: "durable-case-write-failed",
    });
    error.mockRestore();
  });

  it("acknowledges an unexpected topic without changing anything", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await customerRedactAction(
      complianceArgs("SHOP_REDACT", { shop_domain: SHOP }),
    );

    expect(response.status).toBe(200);
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
    expect(db.analyticsSalesLine.groupBy).not.toHaveBeenCalled();
    for (const mock of allDeleteManyMocks()) {
      expect(mock).not.toHaveBeenCalled();
    }
    warn.mockRestore();
  });
});
