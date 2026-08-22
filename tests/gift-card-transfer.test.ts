import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

/** Every mocked provider/settings call: any arguments, any resolved value. */
type ProviderCall = (...args: never[]) => Promise<unknown>;

// The two provider service modules are mocked; the REAL provider-operation
// ledger runs against the Prisma mock, because the point of these tests is the
// order and the guards between the two — a ledger row committed before every
// send, and a terminal row that never re-sends.
const shopify = vi.hoisted(() => {
  // The orchestrator branches on `instanceof ShopifyGiftCardUserError`, so the
  // class the tests throw must be the class the module under test imports.
  class ShopifyGiftCardUserError extends Error {
    readonly codes: string[];
    constructor(message: string, codes: string[] = []) {
      super(message);
      this.name = "ShopifyGiftCardUserError";
      this.codes = codes;
    }
  }
  // The service calls are typed loosely on purpose: each test decides the shape
  // it wants back, and the module under test owns the real types.
  return {
    ShopifyGiftCardUserError,
    minorToDecimal: vi.fn((amountMinor: number) =>
      (amountMinor / 100).toFixed(2),
    ),
    findGiftCards: vi.fn<ProviderCall>(async () => []),
    getGiftCard: vi.fn<ProviderCall>(async () => null),
    // The debit-proof read. Empty-and-complete means ABSENT — a test proving a
    // landed debit stubs a history whose note names the transfer id.
    listGiftCardTransactions: vi.fn<ProviderCall>(async () => ({
      transactions: [],
      complete: true,
    })),
    debitGiftCard: vi.fn<ProviderCall>(async () => null),
    creditGiftCard: vi.fn<ProviderCall>(async () => null),
  };
});

const square = vi.hoisted(() => ({
  retrieveGiftCardFromGan: vi.fn<ProviderCall>(async () => null),
  createPhysicalGiftCard: vi.fn<ProviderCall>(async () => null),
  activateGiftCard: vi.fn<ProviderCall>(async () => null),
  findGiftCardActivationByReference: vi.fn<ProviderCall>(async () => null),
}));

const shopSettings = vi.hoisted(() => ({
  getShopSettings: vi.fn<ProviderCall>(async () => ({
    squareSyncLocationId: "LOC-1",
  })),
}));

vi.mock("../app/.server/shopify/gift-cards", () => shopify);
vi.mock("../app/.server/square/gift-cards", () => square);
vi.mock("../app/.server/shop-settings", () => shopSettings);
// Marked passthrough: the assertions can prove the GAN was encrypted on the way
// in and decrypted on the way out without a key.
vi.mock("../app/.server/square/crypto", () => ({
  encryptToken: vi.fn((value: string) => `enc:${value}`),
  decryptToken: vi.fn((value: string) => value.replace(/^enc:/, "")),
}));

import prisma from "../app/db.server";
import {
  executeGiftCardTransfer,
  listAttentionTransfers,
  listRecentTransfers,
  resumeGiftCardTransfer,
  rollbackGiftCardTransfer,
  searchShopifyGiftCards,
  validateTransferPreconditions,
} from "../app/.server/gift-card-transfer";
import { SquareApiError } from "../app/.server/square/client";
import type { AdminGraphqlClient } from "../app/.server/shopify-products";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const GIFT_CARD_ID = "gid://shopify/GiftCard/1";
const GAN = "7782731234567890";
const GAN_LAST4 = "7890";
const AMOUNT_MINOR = 2500;

const admin = { graphql: vi.fn() } as unknown as AdminGraphqlClient;

function shopifyCard(overrides: Record<string, unknown> = {}) {
  return {
    id: GIFT_CARD_ID,
    lastCharacters: "abcd",
    maskedCode: "•••• abcd",
    enabled: true,
    balanceMinor: AMOUNT_MINOR,
    currencyCode: "USD",
    createdAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function squareCardRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "sq-card-1",
    gan: GAN,
    state: "PENDING",
    balanceMinor: 0,
    currencyCode: "USD",
    ...overrides,
  };
}

/** A stored transfer as resume/rollback load it. */
function transferRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "transfer-1",
    shop: SHOP,
    status: "DEBITED",
    amountMinor: AMOUNT_MINOR,
    currencyCode: "USD",
    shopifyGiftCardId: GIFT_CARD_ID,
    shopifyMaskedCode: "•••• abcd",
    shopifyLastCharacters: "abcd",
    shopifyDebitTransactionId: "shopify-debit-1",
    shopifyCreditTransactionId: null,
    squareGanEncrypted: `enc:${GAN}`,
    squareGanFingerprint: "gan-fingerprint",
    squareGanLast4: GAN_LAST4,
    squareGiftCardId: null,
    squareActivityId: null,
    operationAction: null,
    operationClaimId: null,
    operationClaimedAt: null,
    error: null,
    createdAt: new Date("2026-07-28T10:00:00.000Z"),
    completedAt: null,
    ...overrides,
  };
}

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`shop`,`clientToken`)",
    { code: "P2002", clientVersion: "6.16.3" },
  );
}

/** Every idempotency key the ledger staged, in order. */
function ledgerKeys(): string[] {
  return db.providerOperation.upsert.mock.calls.map(
    (call: PrismaCallArgs) =>
      call[0].where.provider_idempotencyKey.idempotencyKey as string,
  );
}

/** The data of the guarded transfer transition that ran last. */
function lastTransition(): PrismaCallArgs {
  return db.giftCardTransfer.updateMany.mock.calls.at(-1)?.[0];
}

function transitionTo(status: string): PrismaCallArgs | undefined {
  return db.giftCardTransfer.updateMany.mock.calls
    .map((call: PrismaCallArgs) => call[0])
    .find((args: PrismaCallArgs) => args?.data?.status === status);
}

beforeEach(() => {
  // The ledger's guarded claim and its strict transitions both need a matched
  // row; count 1 is "this worker owns the step".
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  db.giftCardTransfer.updateMany.mockResolvedValue({ count: 1 });
  db.giftCardTransfer.findFirst.mockResolvedValue(null);

  shopify.getGiftCard.mockResolvedValue(shopifyCard());
  shopify.findGiftCards.mockResolvedValue([shopifyCard()]);
  shopify.debitGiftCard.mockResolvedValue({
    transactionId: "shopify-debit-1",
    balanceMinor: 0,
    currencyCode: "USD",
  });
  shopify.creditGiftCard.mockResolvedValue({
    transactionId: "shopify-credit-1",
    balanceMinor: AMOUNT_MINOR,
    currencyCode: "USD",
  });

  square.retrieveGiftCardFromGan.mockResolvedValue(null);
  square.createPhysicalGiftCard.mockResolvedValue(squareCardRow());
  square.activateGiftCard.mockResolvedValue({
    activityId: "sq-activity-1",
    giftCardId: "sq-card-1",
    balanceMinor: AMOUNT_MINOR,
  });
  square.findGiftCardActivationByReference.mockResolvedValue({
    activityId: "sq-activity-1",
    giftCardId: "sq-card-1",
    amountMinor: AMOUNT_MINOR,
    currencyCode: "USD",
  });

  shopSettings.getShopSettings.mockResolvedValue({
    squareSyncLocationId: "LOC-1",
  });
});

function execute(overrides: Record<string, string> = {}) {
  return executeGiftCardTransfer(admin, SHOP, {
    giftCardId: GIFT_CARD_ID,
    gan: GAN,
    clientToken: "token-1",
    ...overrides,
  });
}

describe("executeGiftCardTransfer — happy path", () => {
  it("commits every ledger row before its provider call and completes", async () => {
    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("COMPLETED");
    const transferId = result.transfer?.id as string;

    // Three ledgered steps, in order, keyed by the transfer id.
    expect(ledgerKeys()).toEqual([
      `gct:${transferId}:debit`,
      `gct:${transferId}:square-create`,
      `gct:${transferId}:square-activate`,
    ]);

    // The intent row is committed BEFORE the send it describes — the whole
    // point of the ledger.
    const staged = db.providerOperation.upsert.mock.invocationCallOrder;
    expect(staged[0]).toBeLessThan(
      shopify.debitGiftCard.mock.invocationCallOrder[0],
    );
    expect(staged[1]).toBeLessThan(
      square.createPhysicalGiftCard.mock.invocationCallOrder[0],
    );
    expect(staged[2]).toBeLessThan(
      square.activateGiftCard.mock.invocationCallOrder[0],
    );

    // The activation carries the transfer id, so a later read can prove the
    // activation on the card is ours.
    expect(square.activateGiftCard).toHaveBeenCalledWith(
      SHOP,
      expect.objectContaining({
        gan: GAN,
        locationId: "LOC-1",
        amountMinor: AMOUNT_MINOR,
        currencyCode: "USD",
        referenceId: transferId,
      }),
    );

    // The row froze the amount and stored the GAN encrypted, last 4 in clear.
    const created = db.giftCardTransfer.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      shop: SHOP,
      status: "PENDING",
      amountMinor: AMOUNT_MINOR,
      currencyCode: "USD",
      clientToken: "token-1",
      squareGanEncrypted: `enc:${GAN}`,
      squareGanLast4: GAN_LAST4,
    });

    // Both status changes are guarded on the states they may fire from.
    expect(transitionTo("DEBITED")?.where.status.in).toEqual([
      "PENDING",
      "NEEDS_ATTENTION",
    ]);
    expect(lastTransition().data.status).toBe("COMPLETED");
    expect(lastTransition().where).toMatchObject({
      id: transferId,
      shop: SHOP,
    });
    expect(lastTransition().where.status.in).toEqual([
      "DEBITED",
      "NEEDS_ATTENTION",
    ]);
  });

  it("skips the Square registration when the GAN is already known", async () => {
    square.retrieveGiftCardFromGan.mockResolvedValue(squareCardRow());

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(ledgerKeys().some((key) => key.endsWith(":square-create"))).toBe(
      false,
    );
  });
});

describe("executeGiftCardTransfer — definitive failures", () => {
  it("ends FAILED on a rejected debit and never touches Square", async () => {
    shopify.debitGiftCard.mockRejectedValue(
      new shopify.ShopifyGiftCardUserError("Gift card is disabled", [
        "GIFT_CARD_DISABLED",
      ]),
    );

    const result = await execute();

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("FAILED");
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
    // Only the debit was ever staged.
    expect(ledgerKeys()).toHaveLength(1);
    // The ledger records a definitive rejection, not an ambiguity.
    const marked = db.providerOperation.updateMany.mock.calls
      .map((call: PrismaCallArgs) => call[0])
      .find((args: PrismaCallArgs) => args?.data?.status === "ERROR");
    expect(marked).toBeTruthy();
  });

  it("credits the frozen amount back and ends ROLLED_BACK when activation is refused", async () => {
    square.activateGiftCard.mockRejectedValue(
      new SquareApiError(400, { errors: [{ detail: "Card already active" }] }),
    );

    const result = await execute();

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("ROLLED_BACK");
    expect(shopify.creditGiftCard).toHaveBeenCalledWith(
      admin,
      SHOP,
      expect.objectContaining({
        giftCardId: GIFT_CARD_ID,
        amountMinor: AMOUNT_MINOR,
        currencyCode: "USD",
      }),
    );
    expect(ledgerKeys().at(-1)).toMatch(/:credit$/);
  });

  it("ends NEEDS_ATTENTION when the rollback credit also fails", async () => {
    square.activateGiftCard.mockRejectedValue(
      new SquareApiError(400, { errors: [{ detail: "Card already active" }] }),
    );
    shopify.creditGiftCard.mockRejectedValue(new Error("socket hang up"));

    const result = await execute();

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(result.message).toContain("outcome is uncertain");
  });
});

describe("executeGiftCardTransfer — ambiguous activation", () => {
  it("completes without crediting when the card reads ACTIVE for the exact amount", async () => {
    square.retrieveGiftCardFromGan
      // Validation: Square does not know this GAN yet.
      .mockResolvedValueOnce(null)
      // Resolution after the timeout: our activation did land.
      .mockResolvedValueOnce(
        squareCardRow({ state: "ACTIVE", balanceMinor: AMOUNT_MINOR }),
      );
    square.activateGiftCard.mockRejectedValue(new Error("network timeout"));

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("COMPLETED");
    // A landed activation plus a credit pays twice. Never credit.
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
    // The ledger records it as VERIFIED — proven by a read, not by a clean
    // provider answer.
    const verified = db.providerOperation.updateMany.mock.calls
      .map((call: PrismaCallArgs) => call[0])
      .find((args: PrismaCallArgs) => args?.data?.status === "VERIFIED");
    expect(verified).toBeTruthy();
  });

  it("does not roll back from a possibly stale PENDING read after a timeout", async () => {
    square.retrieveGiftCardFromGan
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        squareCardRow({ state: "PENDING", balanceMinor: 0 }),
      );
    square.activateGiftCard.mockRejectedValue(new Error("network timeout"));

    const result = await execute();

    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("treats a final Square 5xx as ambiguous and never credits Shopify", async () => {
    square.retrieveGiftCardFromGan
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        squareCardRow({ state: "ACTIVE", balanceMinor: AMOUNT_MINOR }),
      );
    square.activateGiftCard.mockRejectedValue(
      new SquareApiError(500, { errors: [{ detail: "upstream failed" }] }),
    );

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("COMPLETED");
    expect(square.findGiftCardActivationByReference).toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("stops at NEEDS_ATTENTION and credits nothing when the card cannot be read", async () => {
    square.retrieveGiftCardFromGan
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("square unreachable"));
    square.activateGiftCard.mockRejectedValue(new Error("network timeout"));

    const result = await execute();

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("stops at NEEDS_ATTENTION when the debit outcome cannot be read back", async () => {
    shopify.debitGiftCard.mockRejectedValue(new Error("network timeout"));
    shopify.listGiftCardTransactions.mockRejectedValue(
      new Error("shopify unreachable"),
    );

    const result = await execute();

    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
  });

  it("stops at NEEDS_ATTENTION when the history shows no debit for this transfer", async () => {
    // The plan's confirm-to-execute race: the customer emptied the card online
    // in the same window, so the balance is zero but the history holds no debit
    // naming this transfer. Continuing to Square would hand out money that was
    // never taken — the transfer must stop for a human instead.
    shopify.debitGiftCard.mockRejectedValue(new Error("network timeout"));
    shopify.listGiftCardTransactions.mockResolvedValue({
      transactions: [
        { id: "tx-online", kind: "DEBIT", amountMinor: 5000, note: null },
      ],
      complete: true,
    });

    const result = await execute();

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
  });

  it("stops at NEEDS_ATTENTION when the history is too long to prove a negative", async () => {
    // A complete=false history means the one-page read may simply have missed
    // our debit, so absence is not proof — never continue and never credit off
    // a truncated answer.
    shopify.debitGiftCard.mockRejectedValue(new Error("network timeout"));
    shopify.listGiftCardTransactions.mockResolvedValue({
      transactions: [],
      complete: false,
    });

    const result = await execute();

    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(square.activateGiftCard).not.toHaveBeenCalled();
  });

  it("continues to Square when the history proves the debit landed", async () => {
    shopify.debitGiftCard.mockRejectedValue(new Error("network timeout"));
    // The note names the transfer id the create minted, so the stub reads it
    // back off the created row rather than guessing the mock sequence.
    shopify.listGiftCardTransactions.mockImplementation(async () => {
      const created = await db.giftCardTransfer.create.mock.results[0]?.value;
      return {
        transactions: [
          {
            id: "tx-verified",
            kind: "DEBIT",
            amountMinor: 5000,
            note: `Quadru gift card transfer ${created.id}`,
          },
        ],
        complete: true,
      };
    });

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("COMPLETED");
    expect(square.activateGiftCard).toHaveBeenCalledTimes(1);
  });
});

describe("executeGiftCardTransfer — double submit", () => {
  it("returns a delayed retry before rechecking cards that already changed", async () => {
    const existing = transferRow({ status: "COMPLETED", id: "transfer-9" });
    db.giftCardTransfer.findFirst.mockImplementation(
      async (args: PrismaCallArgs) =>
        args?.where?.clientToken ? existing : null,
    );
    shopify.getGiftCard.mockResolvedValue(shopifyCard({ balanceMinor: 0 }));

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.id).toBe("transfer-9");
    expect(shopify.getGiftCard).not.toHaveBeenCalled();
    expect(square.retrieveGiftCardFromGan).not.toHaveBeenCalled();
  });

  it("returns the existing transfer and sends nothing", async () => {
    const existing = transferRow({ status: "COMPLETED", id: "transfer-9" });
    db.giftCardTransfer.create.mockRejectedValue(p2002());
    db.giftCardTransfer.findFirst.mockImplementation(
      async (args: PrismaCallArgs) =>
        args?.where?.clientToken ? existing : null,
    );

    const result = await execute();

    expect(result.ok).toBe(true);
    expect(result.transfer?.id).toBe("transfer-9");
    expect(result.transfer?.status).toBe("COMPLETED");
    expect(shopify.debitGiftCard).not.toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });
});

describe("executeGiftCardTransfer — guarded transitions", () => {
  it("re-reads and reports the winner when a transition matches no row", async () => {
    const winner = transferRow({ status: "COMPLETED" });
    db.giftCardTransfer.updateMany.mockResolvedValue({ count: 0 });
    db.giftCardTransfer.findFirst.mockImplementation(
      async (args: PrismaCallArgs) => (args?.where?.id ? winner : null),
    );

    const result = await execute();

    // The debit landed, but another worker owns the row now: report its state
    // and go no further.
    expect(result.transfer?.status).toBe("COMPLETED");
    expect(square.createPhysicalGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
    expect(db.giftCardTransfer.update).not.toHaveBeenCalled();
  });
});

describe("validateTransferPreconditions", () => {
  it("accepts a fresh card and mints a client token without writing", async () => {
    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: `${GAN.slice(0, 8)} ${GAN.slice(8)}`,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ganLast4).toBe(GAN_LAST4);
    expect(result.clientToken).toMatch(/[0-9a-f-]{36}/);
    expect(db.giftCardTransfer.create).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });

  it("refuses a card with no balance", async () => {
    shopify.getGiftCard.mockResolvedValue(shopifyCard({ balanceMinor: 0 }));

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("no balance"),
    });
  });

  it("refuses a balance over the Square compliance cap", async () => {
    shopify.getGiftCard.mockResolvedValue(
      shopifyCard({ balanceMinor: 200_001 }),
    );

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("2,000"),
    });
  });

  it("refuses an unsupported currency", async () => {
    shopify.getGiftCard.mockResolvedValue(shopifyCard({ currencyCode: "GBP" }));

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("USD"),
    });
  });

  it("refuses a Square card in another currency", async () => {
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ currencyCode: "CAD" }),
    );

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("different currency"),
    });
  });

  it("accepts a PENDING Square card that omits its currency", async () => {
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ currencyCode: null }),
    );

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result.ok).toBe(true);
  });

  it("refuses a Square card that is already active", async () => {
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ state: "ACTIVE", balanceMinor: 5000 }),
    );

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("already active"),
    });
  });

  it("refuses a GAN that is not 13 to 19 digits", async () => {
    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: "7782-73",
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("digits"),
    });
    expect(square.retrieveGiftCardFromGan).not.toHaveBeenCalled();
  });

  it("refuses a second transfer for a card that already has one running", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue({ id: "transfer-1" });

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("already running"),
    });
  });

  it("refuses when no Square location is set", async () => {
    shopSettings.getShopSettings.mockResolvedValue({
      squareSyncLocationId: null,
    });
    db.squareLocation.findFirst = vi.fn(async () => null);

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("Settings"),
    });
  });

  it("falls back to the first ACTIVE Square location only", async () => {
    shopSettings.getShopSettings.mockResolvedValue({
      squareSyncLocationId: null,
    });
    db.squareLocation.findFirst = vi.fn(async () => ({
      squareLocationId: "LOC-FALLBACK",
    }));

    const result = await validateTransferPreconditions(admin, SHOP, {
      giftCardId: GIFT_CARD_ID,
      gan: GAN,
    });

    expect(result.ok).toBe(true);
    // The cached location table keeps every status Square reports, and an
    // INACTIVE location refuses every activation — the fallback must never
    // pick one.
    expect(db.squareLocation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shop: SHOP, status: "ACTIVE" } }),
    );
  });
});

describe("searchShopifyGiftCards", () => {
  it("refuses a query under four characters without calling Shopify", async () => {
    const result = await searchShopifyGiftCards(admin, SHOP, " ab ");

    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("4"),
    });
    expect(shopify.findGiftCards).not.toHaveBeenCalled();
  });

  it("passes the trimmed query through", async () => {
    const result = await searchShopifyGiftCards(admin, SHOP, "  abcd  ");

    expect(result.ok).toBe(true);
    expect(shopify.findGiftCards).toHaveBeenCalledWith(admin, SHOP, "abcd");
  });
});

describe("resumeGiftCardTransfer", () => {
  it("completes a stuck transfer whose Square card already holds the amount", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(
      transferRow({ status: "NEEDS_ATTENTION" }),
    );
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ state: "ACTIVE", balanceMinor: AMOUNT_MINOR }),
    );

    const result = await resumeGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("COMPLETED");
    expect(square.activateGiftCard).not.toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("re-drives the Square steps for a debited transfer", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    shopify.getGiftCard.mockResolvedValue(shopifyCard({ balanceMinor: 0 }));

    const result = await resumeGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(true);
    expect(shopify.debitGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).toHaveBeenCalledWith(
      SHOP,
      expect.objectContaining({ referenceId: "transfer-1", gan: GAN }),
    );
  });

  it("stops when the Square card is active with another balance", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ state: "ACTIVE", balanceMinor: 1000 }),
    );

    const result = await resumeGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(result.transfer?.status).toBe("NEEDS_ATTENTION");
    expect(square.activateGiftCard).not.toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("refuses a transfer that already finished", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(
      transferRow({ status: "COMPLETED" }),
    );

    const result = await resumeGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(shopify.debitGiftCard).not.toHaveBeenCalled();
    expect(square.activateGiftCard).not.toHaveBeenCalled();
  });
});

describe("rollbackGiftCardTransfer", () => {
  it("sends no provider calls when another recovery action owns the claim", async () => {
    const claimed = transferRow({
      status: "NEEDS_ATTENTION",
      operationAction: "RESUME",
      operationClaimId: "other-worker",
      operationClaimedAt: new Date(),
    });
    db.giftCardTransfer.findFirst.mockResolvedValue(claimed);
    db.giftCardTransfer.updateMany.mockResolvedValue({ count: 0 });

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("already running");
    expect(square.retrieveGiftCardFromGan).not.toHaveBeenCalled();
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("verifies a previous ambiguous credit instead of sending it twice", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(
      transferRow({ status: "NEEDS_ATTENTION" }),
    );
    square.retrieveGiftCardFromGan.mockResolvedValue(squareCardRow());
    // No activation landed — the earlier attempt failed before Square took
    // the money, which is the only state that reaches the credit at all.
    square.findGiftCardActivationByReference.mockResolvedValue(null);
    db.providerOperation.upsert.mockImplementation(
      async (args: PrismaCallArgs) => ({
        ...args.create,
        attempts: 1,
        status: "RECONCILING",
        reconciliationResult: null,
        providerResponseId: null,
      }),
    );
    shopify.listGiftCardTransactions.mockResolvedValue({
      transactions: [
        {
          id: "credit-that-landed",
          kind: "CREDIT",
          amountMinor: AMOUNT_MINOR,
          note: "Quadru gift card transfer transfer-1 rollback",
        },
      ],
      complete: true,
    });

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("ROLLED_BACK");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
    expect(lastTransition().data.shopifyCreditTransactionId).toBe(
      "credit-that-landed",
    );
  });

  it("refuses to credit once the money is on the Square card", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ state: "ACTIVE", balanceMinor: AMOUNT_MINOR }),
    );

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("Resume");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("credits the frozen amount when the card was never activated", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(squareCardRow());
    square.findGiftCardActivationByReference.mockResolvedValue(null);

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(true);
    expect(result.transfer?.status).toBe("ROLLED_BACK");
    // The credit ran only after the activity history proved no ACTIVATE
    // belongs to this transfer — a PENDING card read alone is not that proof.
    expect(square.findGiftCardActivationByReference).toHaveBeenCalledWith(
      SHOP,
      "sq-card-1",
      "transfer-1",
    );
    expect(shopify.creditGiftCard).toHaveBeenCalledWith(
      admin,
      SHOP,
      expect.objectContaining({ amountMinor: AMOUNT_MINOR }),
    );
  });

  it("refuses to credit when the activity history holds this transfer's activation", async () => {
    // The card read can lag a landed ACTIVATE: the card still says PENDING
    // while the activity list already carries the activation. The credit must
    // lose to the stronger read, or the customer is paid on both cards.
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(squareCardRow());

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("Resume");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("credits nothing when the activity history cannot be read", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(squareCardRow());
    square.findGiftCardActivationByReference.mockRejectedValue(
      new Error("square unreachable"),
    );

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("credits nothing when the Square card is active with a partial balance", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockResolvedValue(
      squareCardRow({ state: "ACTIVE", balanceMinor: 1000 }),
    );

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("credits nothing when Square cannot be read", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(transferRow());
    square.retrieveGiftCardFromGan.mockRejectedValue(
      new Error("square unreachable"),
    );

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });

  it("credits nothing when the Shopify card was never debited", async () => {
    db.giftCardTransfer.findFirst.mockResolvedValue(
      transferRow({
        status: "NEEDS_ATTENTION",
        shopifyDebitTransactionId: null,
      }),
    );
    square.retrieveGiftCardFromGan.mockResolvedValue(null);
    shopify.getGiftCard.mockResolvedValue(shopifyCard());

    const result = await rollbackGiftCardTransfer(admin, SHOP, "transfer-1");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("nothing to restore");
    expect(shopify.creditGiftCard).not.toHaveBeenCalled();
  });
});

describe("transfer lists", () => {
  it("serializes dates and hides the encrypted GAN", async () => {
    db.giftCardTransfer.findMany.mockResolvedValue([
      transferRow({
        status: "COMPLETED",
        completedAt: new Date("2026-07-28T10:01:00.000Z"),
      }),
    ]);

    const [view] = await listRecentTransfers(SHOP);

    expect(view).toEqual({
      id: "transfer-1",
      status: "COMPLETED",
      amountMinor: AMOUNT_MINOR,
      currencyCode: "USD",
      shopifyMaskedCode: "•••• abcd",
      shopifyLastCharacters: "abcd",
      squareGanLast4: GAN_LAST4,
      error: null,
      createdAt: "2026-07-28T10:00:00.000Z",
      completedAt: "2026-07-28T10:01:00.000Z",
    });
    expect(db.giftCardTransfer.findMany.mock.calls[0][0]).toMatchObject({
      where: { shop: SHOP },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
  });

  it("asks for attention rows and stale running rows", async () => {
    db.giftCardTransfer.findMany.mockResolvedValue([]);

    await listAttentionTransfers(SHOP);

    const where = db.giftCardTransfer.findMany.mock.calls[0][0].where;
    expect(where.OR[0]).toEqual({ status: "NEEDS_ATTENTION" });
    expect(where.OR[1].status.in).toEqual(["PENDING", "DEBITED"]);
    expect(where.OR[1].createdAt.lt.getTime()).toBeLessThanOrEqual(
      Date.now() - 15 * 60 * 1000,
    );
  });
});
