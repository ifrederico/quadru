import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import { createPrismaMock, type PrismaCallArgs, type PrismaMock } from "./helpers/prisma-mock";
import { installOAuthStateStore } from "./helpers/oauth-state-store";
import { makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { authenticateAdminMock } = vi.hoisted(() => ({
  authenticateAdminMock: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateAdminMock },
}));

// exchangeCode / getMerchant hit Square over the network; startFullRefresh
// detaches a long-running promise. Stub all three — this file is about the
// callback's *ordering* decisions, not their internals.
vi.mock("../app/.server/square/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app/.server/square/oauth")>();
  return { ...actual, exchangeCode: vi.fn() };
});
vi.mock("../app/.server/square/merchant", () => ({
  getMerchant: vi.fn(async () => ({
    merchantId: "merchant-new",
    businessName: "New Biz",
    mainLocationId: "loc-1",
  })),
}));
vi.mock("../app/.server/square/refresh", () => ({
  startDeltaRefresh: vi.fn(async () => ({ refreshLogId: "log-1" })),
}));

import prisma from "../app/db.server";
import {
  createAuthorizationState,
  exchangeCode,
} from "../app/.server/square/oauth";
import { startDeltaRefresh } from "../app/.server/square/refresh";
import { loader } from "../app/routes/app.square-auth-complete";
import { loader as publicCallbackLoader } from "../app/routes/square.auth.callback";

const db = prisma as unknown as PrismaMock;
const exchangeCodeMock = vi.mocked(exchangeCode);
const startDeltaRefreshMock = vi.mocked(startDeltaRefresh);

const SHOP = "shop-a.myshopify.com";

function tokensFor(merchantId: string) {
  return {
    access_token: "access",
    refresh_token: "refresh",
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    merchant_id: merchantId,
    scope: "ITEMS_READ",
  };
}

async function stateFor(shop: string): Promise<string> {
  return createAuthorizationState({ shop, sessionId: `session-${shop}` });
}

// Mirrors what Shopify Admin actually puts on the embedded document request
// after the public callback hands the top-level browser to admin.shopify.com.
const EMBEDDED_PARAMS = {
  embedded: "1",
  shop: SHOP,
  host: "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvc2hvcC1h",
  id_token: "header.payload.signature",
};

async function loaderArgs(
  extraParams: Record<string, string> = {},
): Promise<LoaderFunctionArgs> {
  const url = new URL("https://example.com/app/square-auth-complete");
  url.searchParams.set("code", "auth-code");
  url.searchParams.set("state", await stateFor(SHOP));
  for (const [key, value] of Object.entries(extraParams)) {
    url.searchParams.set(key, value);
  }
  return { request: new Request(url), params: {}, context: {} } as LoaderFunctionArgs;
}

// The loader redirects by returning a Response, so a successful run isn't a
// throw — just assert we got a 302 back rather than letting an unexpected
// throw masquerade as a passing test.
async function runLoader() {
  const response = await loader(await loaderArgs());
  expect(response.status).toBe(302);
  return response;
}

beforeEach(() => {
  installOAuthStateStore(db);
  db.squareConnection.upsert.mockResolvedValue({ shop: SHOP });
  authenticateAdminMock.mockResolvedValue({
    session: {
      shop: SHOP,
      id: `session-${SHOP}`,
      onlineAccessInfo: undefined,
    },
  });
});

describe("square.auth.callback — merchant identity", () => {
  it("wipes the cached catalog when the shop reconnects as a different Square merchant", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { merchantId: "merchant-old" }),
    );

    await runLoader();

    // The old merchant's items are keyed by shop, so nothing else would ever
    // remove them.
    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    expect(db.squareVariation.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    expect(db.squareCategory.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });
    expect(db.squareLocation.deleteMany).toHaveBeenCalledWith({ where: { shop: SHOP } });

    // ...and the watermark must go with them, or the first sync for the new
    // merchant would be a delta starting from the old merchant's timestamp.
    // connectedAt is re-stamped for the same reason: this row SURVIVES, so
    // createdAt still points at the previous merchant's connection and the
    // webhook-inbox worker would treat this shop as a long-standing recipient
    // of the new merchant's already-queued deliveries.
    expect(db.squareConnection.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
      data: { catalogSyncedAt: null, connectedAt: expect.any(Date) },
    });

    // The connection row itself survives — persistTokens overwrites it.
    expect(db.squareConnection.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps the cache when the same merchant reconnects", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-same"));
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { merchantId: "merchant-same" }),
    );

    await runLoader();

    expect(db.squareItem.deleteMany).not.toHaveBeenCalled();
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
  });

  it("does not wipe on a first-time connect (no previous connection)", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);

    await runLoader();

    expect(db.squareItem.deleteMany).not.toHaveBeenCalled();
  });

  it("compares merchants before persistTokens overwrites merchantId", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { merchantId: "merchant-old" }),
    );

    await runLoader();

    const readAt = db.squareConnection.findUnique.mock.invocationCallOrder[0];
    const wipeAt = db.squareItem.deleteMany.mock.invocationCallOrder[0];
    const upsertAt = db.squareConnection.upsert.mock.invocationCallOrder[0];
    expect(readAt).toBeLessThan(wipeAt);
    expect(wipeAt).toBeLessThan(upsertAt);
  });
});

describe("square.auth.callback — auto refresh", () => {
  it("kicks off a sync so the merchant lands on a populated Item Library", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);

    await runLoader();

    // startDeltaRefresh escalates to a full pull when there's no watermark, so
    // a first-time connect still gets the whole catalog.
    expect(startDeltaRefreshMock).toHaveBeenCalledWith(SHOP);
  });

  it("refreshes after the wipe, not before — a refresh into a doomed cache is wasted", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { merchantId: "merchant-old" }),
    );

    await runLoader();

    const wipeAt = db.squareItem.deleteMany.mock.invocationCallOrder[0];
    const refreshAt = startDeltaRefreshMock.mock.invocationCallOrder[0];
    expect(wipeAt).toBeLessThan(refreshAt);
  });

  it("clears the watermark on a merchant change so the sync can't run as a delta", async () => {
    // A delta from the old merchant's timestamp would skip everything in the
    // new merchant's catalog that predates it.
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        merchantId: "merchant-old",
        catalogSyncedAt: new Date("2026-01-01T00:00:00Z"),
      }),
    );

    await runLoader();

    const clearAt = db.squareConnection.updateMany.mock.invocationCallOrder[0];
    const refreshAt = startDeltaRefreshMock.mock.invocationCallOrder[0];
    expect(clearAt).toBeLessThan(refreshAt);
  });
});

describe("square.auth.callback — enrichment stays non-fatal", () => {
  it("redirects even when the merchant profile fetch fails", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);
    db.squareConnection.update.mockRejectedValue(new Error("profile blew up"));

    const response = await runLoader();

    expect(response.headers.get("location")).toContain("square=connected");
    expect(startDeltaRefreshMock).toHaveBeenCalledWith(SHOP);
  });
});

// Guard the pre-auth branches: a bad state must never reach exchangeCode.
describe("square.auth.callback — state verification", () => {
  it("rejects a missing state without calling Square", async () => {
    const url = new URL("https://example.com/square/auth/callback");
    url.searchParams.set("code", "auth-code");
    const args = { request: new Request(url), params: {}, context: {} } as LoaderFunctionArgs;

    await expect(loader(args)).rejects.toMatchObject({ status: 400 });
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  it("redirects with square=denied when the merchant declines", async () => {
    const url = new URL("https://example.com/square/auth/callback");
    url.searchParams.set("state", await stateFor(SHOP));
    url.searchParams.set("error", "access_denied");
    const args = { request: new Request(url), params: {}, context: {} } as LoaderFunctionArgs;

    const response = await loader(args);

    expect(response.headers.get("location")).toContain("square=denied");
    expect(exchangeCodeMock).not.toHaveBeenCalled();
    expect((db.squareItem.deleteMany as PrismaCallArgs).mock.calls).toHaveLength(0);
  });

  it("rejects a replayed state — a consumed nonce can't drive a second link", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);

    const state = await stateFor(SHOP);
    const firstUrl = new URL("https://example.com/square/auth/callback");
    firstUrl.searchParams.set("code", "auth-code");
    firstUrl.searchParams.set("state", state);
    const first = await loader({
      request: new Request(firstUrl),
      params: {},
      context: {},
    } as LoaderFunctionArgs);
    expect(first.status).toBe(302);

    // Replay the exact same state: the single-use nonce is already consumed.
    const replayUrl = new URL("https://example.com/square/auth/callback");
    replayUrl.searchParams.set("code", "auth-code-2");
    replayUrl.searchParams.set("state", state);
    await expect(
      loader({
        request: new Request(replayUrl),
        params: {},
        context: {},
      } as LoaderFunctionArgs),
    ).rejects.toMatchObject({ status: 400 });

    // Only the first (legitimate) callback ever exchanged a code.
    expect(exchangeCodeMock).toHaveBeenCalledTimes(1);
  });

  it("links the shop bound to the nonce, not one claimed by a tampered state", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);

    // A state minted for SHOP whose signed payload has been re-pointed at
    // another shop: the HMAC no longer matches, so consume rejects it and the
    // attacker's shop never receives the link.
    const state = await stateFor(SHOP);
    const dotIndex = state.lastIndexOf(".");
    const payload = state.slice(0, dotIndex);
    const lastChar = payload.at(-1);
    const replacement = lastChar === "A" ? "B" : "A";
    const tampered = `${payload.slice(0, -1) + replacement}${state.slice(dotIndex)}`;

    const url = new URL("https://example.com/square/auth/callback");
    url.searchParams.set("code", "auth-code");
    url.searchParams.set("state", tampered);
    await expect(
      loader({
        request: new Request(url),
        params: {},
        context: {},
      } as LoaderFunctionArgs),
    ).rejects.toMatchObject({ status: 400 });
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  it("rejects a callback authenticated as a different Shopify session", async () => {
    authenticateAdminMock.mockResolvedValue({
      session: {
        shop: SHOP,
        id: "different-session",
        onlineAccessInfo: undefined,
      },
    });
    const url = new URL("https://example.com/app/square-auth-complete");
    url.searchParams.set("code", "auth-code");
    url.searchParams.set("state", await stateFor(SHOP));

    await expect(
      loader({
        request: new Request(url),
        params: {},
        context: {},
      } as LoaderFunctionArgs),
    ).rejects.toMatchObject({ status: 403 });
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  // The account-linking CSRF this whole flow exists to stop: an attacker mints
  // a state bound to THEIR shop, phishes the authorize URL to a victim, and the
  // victim approves with the victim's own Square credentials. Binding the link
  // to the stored shop alone only makes the row self-consistent — it would
  // still hand the victim's Square account to the attacker's shop. The grant is
  // only safe because completion runs under the victim's authenticated Shopify
  // session, which does not match the attacker's shop.
  it("refuses to link when the browser's Shopify session is a different shop", async () => {
    const attackerShop = "attacker.myshopify.com";
    authenticateAdminMock.mockResolvedValue({
      session: {
        shop: "victim.myshopify.com",
        id: "session-victim.myshopify.com",
        onlineAccessInfo: undefined,
      },
    });
    const url = new URL("https://example.com/app/square-auth-complete");
    url.searchParams.set("code", "victim-auth-code");
    url.searchParams.set("state", await stateFor(attackerShop));

    await expect(
      loader({
        request: new Request(url),
        params: {},
        context: {},
      } as LoaderFunctionArgs),
    ).rejects.toMatchObject({ status: 403 });
    expect(exchangeCodeMock).not.toHaveBeenCalled();
    expect(db.squareConnection.upsert).not.toHaveBeenCalled();
  });
});

// This loader already runs INSIDE the admin's app iframe, so a redirect to
// admin.shopify.com would send the frame at a page the admin refuses to be
// framed in — a blank app right after a successful connect.
describe("app.square-auth-complete — stays inside the app frame", () => {
  it("redirects same-origin and forwards the embedded context params", async () => {
    exchangeCodeMock.mockResolvedValue(tokensFor("merchant-new"));
    db.squareConnection.findUnique.mockResolvedValue(null);

    const response = await loader(await loaderArgs(EMBEDDED_PARAMS));
    expect(response.status).toBe(302);

    const location = response.headers.get("location") as string;
    expect(location).not.toContain("admin.shopify.com");
    const target = new URL(location, "https://example.com");
    expect(target.pathname).toBe("/app");
    expect(target.searchParams.get("square")).toBe("connected");
    // Without these the follow-up document request has nothing for
    // authenticate.admin to recover the session from.
    expect(target.searchParams.get("embedded")).toBe("1");
    expect(target.searchParams.get("shop")).toBe(SHOP);
    expect(target.searchParams.get("host")).toBe(EMBEDDED_PARAMS.host);
    expect(target.searchParams.get("id_token")).toBe(EMBEDDED_PARAMS.id_token);
    // Both are spent by now and must not reach the address bar or history.
    expect(target.searchParams.get("code")).toBeNull();
    expect(target.searchParams.get("state")).toBeNull();
  });

  it("keeps the denial branch inside the frame too", async () => {
    const url = new URL("https://example.com/app/square-auth-complete");
    url.searchParams.set("state", await stateFor(SHOP));
    url.searchParams.set("error", "access_denied");
    for (const [key, value] of Object.entries(EMBEDDED_PARAMS)) {
      url.searchParams.set(key, value);
    }

    const response = await loader({
      request: new Request(url),
      params: {},
      context: {},
    } as LoaderFunctionArgs);

    const location = response.headers.get("location") as string;
    expect(location).not.toContain("admin.shopify.com");
    const target = new URL(location, "https://example.com");
    expect(target.pathname).toBe("/app");
    expect(target.searchParams.get("square")).toBe("denied");
    expect(target.searchParams.get("host")).toBe(EMBEDDED_PARAMS.host);
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });
});

describe("square.auth.callback — public handoff", () => {
  it("does not exchange the code before Shopify authenticates the completion route", async () => {
    const state = await stateFor(SHOP);
    const url = new URL("https://example.com/square/auth/callback");
    url.searchParams.set("code", "auth-code");
    url.searchParams.set("state", state);

    const response = await publicCallbackLoader({
      request: new Request(url),
      params: {},
      context: {},
    } as LoaderFunctionArgs);

    const location = new URL(response.headers.get("location") as string);
    expect(location.hostname).toBe("admin.shopify.com");
    expect(location.pathname).toContain("/apps/quadru/app/square-auth-complete");
    expect(location.searchParams.get("code")).toBe("auth-code");
    expect(location.searchParams.get("state")).toBe(state);
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  it("rejects invalid state before redirecting into Shopify Admin", async () => {
    const url = new URL("https://example.com/square/auth/callback");
    url.searchParams.set("code", "auth-code");
    url.searchParams.set("state", "invalid");

    await expect(
      publicCallbackLoader({
        request: new Request(url),
        params: {},
        context: {},
      } as LoaderFunctionArgs),
    ).rejects.toMatchObject({ status: 400 });
    expect(authenticateAdminMock).not.toHaveBeenCalled();
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });
});
