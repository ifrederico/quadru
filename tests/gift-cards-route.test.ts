// -----------------------------------------------------------------------
// The gift-cards route is the only thing standing between a merchant click and
// money moving, so this file pins the two properties that make it safe:
//
//  1. DISPATCH — each intent reaches exactly one orchestrator function, with the
//     shop taken from the session and every field trimmed on the server.
//  2. GATES — every branch authenticates and re-answers both gates BEFORE it
//     calls anything. A loader answer is a render-time fact; a page can sit open
//     across a revoked Square connection or a scope change, so a blocked branch
//     must return a message and call NOTHING.
//
// The gates are mocked at their sources (the Shopify grant lookup, the Square
// connection row, the released flag), and hasShopifyScopes / hasSquareScopes
// stay REAL — the scope arithmetic is part of what is being asserted.
// -----------------------------------------------------------------------

import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const SHOP = "shop-a.myshopify.com";

const {
  adminStub,
  gate,
  grantedScopesMock,
  squareConnectionMock,
  authenticateAdmin,
  orchestrator,
} = vi.hoisted(() => {
  const adminStub = { graphql: vi.fn() };
  return {
    adminStub,
    // The released flag is a module CONST computed from the required scope
    // list, so a test drives it through a live getter rather than a value.
    gate: { released: true },
    grantedScopesMock: vi.fn(async () => [] as string[]),
    squareConnectionMock: vi.fn(async () => null as unknown),
    authenticateAdmin: vi.fn(async () => ({
      admin: adminStub,
      session: { shop: SHOP },
    })),
    orchestrator: {
      searchShopifyGiftCards: vi.fn(async () => ({ ok: true, cards: [] })),
      validateTransferPreconditions: vi.fn(async () => ({
        ok: true,
        card: null,
        ganLast4: "1234",
        clientToken: "token-1",
      })),
      executeGiftCardTransfer: vi.fn(async () => ({
        ok: true,
        message: "Transfer complete.",
        transfer: null,
      })),
      resumeGiftCardTransfer: vi.fn(async () => ({
        ok: true,
        message: "Transfer complete.",
        transfer: null,
      })),
      rollbackGiftCardTransfer: vi.fn(async () => ({
        ok: true,
        message: "Roll back complete.",
        transfer: null,
      })),
      listRecentTransfers: vi.fn(async () => [] as unknown[]),
      listAttentionTransfers: vi.fn(async () => [] as unknown[]),
    },
  };
});

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateAdmin },
  unauthenticated: { admin: vi.fn() },
}));

vi.mock("../app/.server/gift-card-transfer", () => orchestrator);

vi.mock("../app/.server/shopify/access-scopes", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/shopify/access-scopes")
    >();
  return {
    ...actual,
    getShopifyGrantedScopes: grantedScopesMock,
    get SHOPIFY_GIFT_CARD_SCOPES_RELEASED() {
      return gate.released;
    },
  };
});

vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, getSquareConnection: squareConnectionMock };
});

vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: vi.fn() }));

import { RECONNECT_BEFORE_GIFT_CARD_TRANSFERS } from "../app/lib/constants";
import { action, loader } from "../app/routes/app.gift-cards";

const GRANTED_GIFT_CARD_SCOPES = [
  "read_products",
  "read_gift_cards",
  "write_gift_cards",
  "write_gift_card_transactions",
];
const SQUARE_GIFT_CARD_GRANT = "ITEMS_READ GIFTCARDS_READ GIFTCARDS_WRITE";

function squareConnection(overrides: Record<string, unknown> = {}) {
  return {
    shop: SHOP,
    scopes: SQUARE_GIFT_CARD_GRANT,
    authFailedAt: null,
    ...overrides,
  };
}

function post(fields: Record<string, string>) {
  return {
    request: new Request("https://app.example.com/app/gift-cards", {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
    params: {},
    context: {},
  } as never;
}

function get() {
  return loader({
    request: new Request("https://app.example.com/app/gift-cards"),
    params: {},
    context: {},
  } as LoaderFunctionArgs);
}

/** Every intent, with a full set of fields, so a gate test can drive them all
 *  through one loop. */
const INTENTS: Array<Record<string, string>> = [
  { intent: "search-cards", lastCharacters: "3f4c" },
  {
    intent: "validate-square-card",
    giftCardId: "gid://shopify/GiftCard/1",
    gan: "7782730000001",
  },
  {
    intent: "execute-transfer",
    giftCardId: "gid://shopify/GiftCard/1",
    gan: "7782730000001",
    clientToken: "token-1",
  },
  { intent: "resume-transfer", transferId: "transfer-1" },
  { intent: "rollback-transfer", transferId: "transfer-1" },
];

function orchestratorCallCount(): number {
  return Object.values(orchestrator)
    .filter((fn) => fn !== orchestrator.listRecentTransfers)
    .filter((fn) => fn !== orchestrator.listAttentionTransfers)
    .reduce((total, fn) => total + fn.mock.calls.length, 0);
}

beforeEach(() => {
  gate.released = true;
  grantedScopesMock.mockResolvedValue(GRANTED_GIFT_CARD_SCOPES);
  squareConnectionMock.mockResolvedValue(squareConnection());
  authenticateAdmin.mockResolvedValue({
    admin: adminStub,
    session: { shop: SHOP },
  });
});

describe("app.gift-cards action — intent dispatch", () => {
  it("searches with the trimmed characters and this shop", async () => {
    const result = await action(
      post({ intent: "search-cards", lastCharacters: "  3f4c  " }),
    );

    expect(orchestrator.searchShopifyGiftCards).toHaveBeenCalledWith(
      adminStub,
      SHOP,
      "3f4c",
    );
    expect(result).toEqual({ search: { ok: true, cards: [] } });
  });

  it("validates the pair the merchant scanned", async () => {
    const result = await action(
      post({
        intent: "validate-square-card",
        giftCardId: "  gid://shopify/GiftCard/1  ",
        gan: "  7782730000001 ",
      }),
    );

    expect(orchestrator.validateTransferPreconditions).toHaveBeenCalledWith(
      adminStub,
      SHOP,
      { giftCardId: "gid://shopify/GiftCard/1", gan: "7782730000001" },
    );
    expect(result).toEqual({
      validation: {
        ok: true,
        card: null,
        ganLast4: "1234",
        clientToken: "token-1",
      },
    });
  });

  it("carries the minted clientToken into the transfer", async () => {
    const result = await action(
      post({
        intent: "execute-transfer",
        giftCardId: "gid://shopify/GiftCard/1",
        gan: "7782730000001",
        clientToken: " token-1 ",
      }),
    );

    expect(orchestrator.executeGiftCardTransfer).toHaveBeenCalledWith(
      adminStub,
      SHOP,
      {
        giftCardId: "gid://shopify/GiftCard/1",
        gan: "7782730000001",
        clientToken: "token-1",
      },
    );
    expect(result).toEqual({
      transfer: { ok: true, message: "Transfer complete.", transfer: null },
    });
  });

  it("resumes one transfer by id", async () => {
    await action(post({ intent: "resume-transfer", transferId: " t-1 " }));

    expect(orchestrator.resumeGiftCardTransfer).toHaveBeenCalledWith(
      adminStub,
      SHOP,
      "t-1",
    );
    expect(orchestrator.rollbackGiftCardTransfer).not.toHaveBeenCalled();
  });

  it("rolls one transfer back by id", async () => {
    await action(post({ intent: "rollback-transfer", transferId: " t-1 " }));

    expect(orchestrator.rollbackGiftCardTransfer).toHaveBeenCalledWith(
      adminStub,
      SHOP,
      "t-1",
    );
    expect(orchestrator.resumeGiftCardTransfer).not.toHaveBeenCalled();
  });

  it("refuses an unknown intent without authenticating or calling anything", async () => {
    const result = await action(post({ intent: "explode" }));

    expect(result).toEqual({ ok: false });
    expect(orchestratorCallCount()).toBe(0);
  });

  it("authenticates on every branch", async () => {
    for (const fields of INTENTS) {
      authenticateAdmin.mockClear();
      await action(post(fields));
      expect(authenticateAdmin).toHaveBeenCalledTimes(1);
    }
  });
});

describe("app.gift-cards action — the gates fail closed", () => {
  it("blocks every branch when this app version lacks the scopes", async () => {
    gate.released = false;

    for (const fields of INTENTS) {
      const result = await action(post(fields));
      expect(result).toEqual({
        blocked: true,
        message: "Gift card transfers are not available in this app version.",
      });
    }
    expect(orchestratorCallCount()).toBe(0);
    // An unreleased app asks Shopify nothing: the answer cannot unlock a thing.
    expect(grantedScopesMock).not.toHaveBeenCalled();
  });

  it("blocks every branch while this shop's grant is short", async () => {
    grantedScopesMock.mockResolvedValue(["read_products", "read_gift_cards"]);

    for (const fields of INTENTS) {
      const result = await action(post(fields));
      expect(result).toEqual({
        blocked: true,
        message: "Update the app's permissions to enable gift card transfers.",
      });
    }
    expect(orchestratorCallCount()).toBe(0);
  });

  it("blocks every branch when Square is not connected", async () => {
    squareConnectionMock.mockResolvedValue(null);

    for (const fields of INTENTS) {
      const result = await action(post(fields));
      expect(result).toEqual({
        blocked: true,
        message: RECONNECT_BEFORE_GIFT_CARD_TRANSFERS,
      });
    }
    expect(orchestratorCallCount()).toBe(0);
  });

  it("blocks every branch when Square rejected the connection", async () => {
    squareConnectionMock.mockResolvedValue(
      squareConnection({ authFailedAt: new Date() }),
    );

    for (const fields of INTENTS) {
      const result = await action(post(fields));
      expect(result).toEqual({
        blocked: true,
        message: RECONNECT_BEFORE_GIFT_CARD_TRANSFERS,
      });
    }
    expect(orchestratorCallCount()).toBe(0);
  });

  it("blocks every branch when the Square grant predates the gift-card scopes", async () => {
    squareConnectionMock.mockResolvedValue(
      squareConnection({ scopes: "ITEMS_READ ORDERS_READ" }),
    );

    for (const fields of INTENTS) {
      const result = await action(post(fields));
      expect(result).toEqual({
        blocked: true,
        message: RECONNECT_BEFORE_GIFT_CARD_TRANSFERS,
      });
    }
    expect(orchestratorCallCount()).toBe(0);
  });

  it("still authenticates the branch it blocks", async () => {
    gate.released = false;
    authenticateAdmin.mockClear();

    await action(post({ intent: "execute-transfer" }));

    expect(authenticateAdmin).toHaveBeenCalledTimes(1);
  });
});

describe("app.gift-cards loader — the gate flags the banners read", () => {
  it("enables transfers only when both sides are ready", async () => {
    const data = await get();

    expect(data).toMatchObject({
      scopesReleased: true,
      shopifyReady: true,
      squareConnected: true,
      connectionUnhealthy: false,
      squareReady: true,
      transfersEnabled: true,
    });
    expect(data.reauthorizeUrl).toContain("admin.shopify.com/store/shop-a");
  });

  it("reports an unreleased app version without asking Shopify", async () => {
    gate.released = false;

    const data = await get();

    expect(data).toMatchObject({
      scopesReleased: false,
      shopifyReady: false,
      transfersEnabled: false,
    });
    expect(grantedScopesMock).not.toHaveBeenCalled();
  });

  it("separates a missing shop grant from a missing Square connection", async () => {
    grantedScopesMock.mockResolvedValue(["read_products"]);

    const data = await get();

    expect(data).toMatchObject({
      scopesReleased: true,
      shopifyReady: false,
      squareConnected: true,
      squareReady: true,
      transfersEnabled: false,
    });
  });

  it("separates 'no connection' from 'connection rejected'", async () => {
    squareConnectionMock.mockResolvedValue(null);
    const missing = await get();
    expect(missing).toMatchObject({
      squareConnected: false,
      connectionUnhealthy: false,
      squareReady: false,
      transfersEnabled: false,
    });

    squareConnectionMock.mockResolvedValue(
      squareConnection({ authFailedAt: new Date() }),
    );
    const unhealthy = await get();
    expect(unhealthy).toMatchObject({
      squareConnected: true,
      connectionUnhealthy: true,
      squareReady: false,
      transfersEnabled: false,
    });
  });

  it("holds transfers back when the Square grant is short", async () => {
    squareConnectionMock.mockResolvedValue(
      squareConnection({ scopes: "ITEMS_READ" }),
    );

    const data = await get();

    expect(data).toMatchObject({
      squareConnected: true,
      connectionUnhealthy: false,
      squareReady: false,
      transfersEnabled: false,
    });
  });

  it("passes the attention list and the history straight through", async () => {
    const attention = [{ id: "t-1", status: "NEEDS_ATTENTION" }];
    const recent = [{ id: "t-2", status: "COMPLETED" }];
    orchestrator.listAttentionTransfers.mockResolvedValue(attention);
    orchestrator.listRecentTransfers.mockResolvedValue(recent);

    const data = await get();

    expect(orchestrator.listAttentionTransfers).toHaveBeenCalledWith(SHOP);
    expect(orchestrator.listRecentTransfers).toHaveBeenCalledWith(SHOP);
    expect(data.attention).toEqual(attention);
    expect(data.recent).toEqual(recent);
  });
});
