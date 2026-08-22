// -----------------------------------------------------------------------
// square/gift-cards — the Square half of the gift-card transfer (V1: Shopify
// web card -> physical Square card).
//
// The counter flow debits the customer's web card, then loads that amount onto
// a blank PHYSICAL Square card the staff member scans. Square needs three
// calls for the second half, and this module is all three:
//   1. read the card behind a GAN (POST /v2/gift-cards/from-gan), to learn
//      whether the card stock is already registered and what state it is in;
//   2. register it if it is not (POST /v2/gift-cards, type PHYSICAL), which
//      creates a PENDING card with a zero balance;
//   3. write the ACTIVATE activity (POST /v2/gift-cards/activities), which is
//      what actually puts money on the card.
//
// ONLY the provider calls live here. The state machine, the ledger keys, the
// rollback decision and the $2,000 balance cap Square's compliance rules
// impose all belong to the orchestrator (app/.server/gift-card-transfer.ts).
// A cap enforced in two places is a cap that drifts, and the orchestrator is
// the one holding the frozen amount the transfer was authorized for.
//
// THE GAN IS A BEARER SECRET. Whoever holds the number can spend the card, so
// it never reaches a log line: squareFetch logs no bodies, the `operation`
// names below are fixed path shapes and never interpolate the number, and no
// error message built here embeds it. The audit record keeps the last four
// digits plus an encrypted copy, nothing else (see the plan's Prisma model).
//
// FAILURE CLASSES, which the orchestrator branches on:
//   - an ordinary SquareApiError 4xx — Square answered and refused. Definitive:
//     nothing landed, so the transfer can roll back with certainty.
//   - SquareApiError 408/425/5xx, a timeout, or a socket failure — AMBIGUOUS.
//     The write may have landed. The orchestrator resolves it from provider
//     truth and never credits Shopify from a possibly stale read.
// Only retrieveGiftCardFromGan catches anything, and only a 404. The writes
// deliberately catch nothing: swallowing an error here would erase the very
// distinction the rollback depends on.
//
// Every call runs on the INTERACTIVE surface — staff is at the counter with
// the customer waiting. Square-Version is pinned app-wide by the shared
// client, so no call here sets a header of its own.
//
// Scopes: GIFTCARDS_READ + GIFTCARDS_WRITE (SQUARE_GIFT_CARDS_SCOPES in
// ./oauth). Connections made before that release must reconnect once; the page
// gates on the stored grant and shows a reconnect banner until they do.
// -----------------------------------------------------------------------

import { SquareApiError, squareFetch } from "./client";

/** One Square gift card, as the orchestrator sees it. */
export interface SquareGiftCard {
  id: string;
  gan: string | null;
  /** PENDING | ACTIVE | DEACTIVATED | BLOCKED | ... — Square's own vocabulary,
   *  kept as a string because the precondition rules live above this module. */
  state: string;
  balanceMinor: number;
  /** PENDING cards commonly omit balance_money, so no currency is known until
   * an activity supplies one. Never invent USD for a missing provider value. */
  currencyCode: string | null;
}

/** Square money: `amount` is ALREADY integer minor units (unlike Shopify's
 *  decimal string), so nothing here multiplies or rounds. The $2,000 cap keeps
 *  every value in this flow far inside the safe integer range. */
interface SquareMoney {
  amount?: number;
  currency?: string;
}

interface SquareGiftCardPayload {
  id?: string;
  gan?: string;
  type?: string;
  state?: string;
  balance_money?: SquareMoney;
}

interface GiftCardResponse {
  gift_card?: SquareGiftCardPayload;
}

interface GiftCardActivityPayload {
  id?: string;
  type?: string;
  gift_card_id?: string;
  gift_card_gan?: string;
  gift_card_balance_money?: SquareMoney;
  activate_activity_details?: {
    amount_money?: SquareMoney;
    reference_id?: string;
  };
}

interface GiftCardActivityResponse {
  gift_card_activity?: GiftCardActivityPayload;
}

interface ListGiftCardActivitiesResponse {
  gift_card_activities?: GiftCardActivityPayload[];
  cursor?: string;
}

/** Project a Square gift card payload. A freshly registered PENDING card
 *  carries no balance object at all, which reads as zero — the state Square
 *  starts every unregistered piece of card stock in. */
function toGiftCard(payload: SquareGiftCardPayload): SquareGiftCard {
  return {
    id: payload.id ?? "",
    gan: payload.gan ?? null,
    state: payload.state ?? "",
    balanceMinor: payload.balance_money?.amount ?? 0,
    currencyCode: payload.balance_money?.currency ?? null,
  };
}

/** POST /v2/gift-cards/from-gan; a 404 means "no card registered under this
 *  GAN" -> null.
 *
 *  A POST that only reads, so a repeat cannot double-apply: it carries the
 *  READ idempotency and the shared policy may resend it after an ambiguous
 *  failure. This is also the truth read the orchestrator uses to resolve an
 *  ambiguous ACTIVATE — state, balance and card id in one call. */
export async function retrieveGiftCardFromGan(
  shop: string,
  gan: string,
): Promise<SquareGiftCard | null> {
  try {
    const data = await squareFetch<GiftCardResponse>(
      shop,
      "/v2/gift-cards/from-gan",
      { method: "POST", body: JSON.stringify({ gan }) },
      {
        surface: "INTERACTIVE",
        operation: "POST /v2/gift-cards/from-gan",
        idempotency: "READ",
      },
    );
    return data.gift_card ? toGiftCard(data.gift_card) : null;
  } catch (error) {
    // Unregistered card stock is the NORMAL case at the counter, not a
    // failure. Every other status (a 403 for a missing scope, a 429, a 5xx)
    // is rethrown so the caller keeps the definitive/ambiguous split.
    if (error instanceof SquareApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * POST /v2/gift-cards — register a PHYSICAL card by GAN. ganSource defaults to
 * "SQUARE" (real card stock); sandbox tests pass "OTHER" with a made-up GAN.
 *
 * The registered card starts PENDING with a zero balance: registration alone
 * moves no money, which is why the orchestrator can run this step and the
 * ACTIVATE step as two separate ledger entries.
 *
 * `idempotencyKey` is Square's own dedupe and is derived from the transfer's
 * ledger row, so it is stable across every attempt of this call. That is the
 * proof a resend cannot mint a second card, and it is why the call is declared
 * IDEMPOTENT instead of leaning on the POST default.
 */
export async function createPhysicalGiftCard(
  shop: string,
  input: {
    gan: string;
    ganSource?: "SQUARE" | "OTHER";
    idempotencyKey: string;
  },
): Promise<SquareGiftCard> {
  const data = await squareFetch<GiftCardResponse>(
    shop,
    "/v2/gift-cards",
    {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: input.idempotencyKey,
        gift_card: {
          type: "PHYSICAL",
          gan_source: input.ganSource ?? "SQUARE",
          gan: input.gan,
        },
      }),
    },
    {
      surface: "INTERACTIVE",
      operation: "POST /v2/gift-cards",
      idempotency: "IDEMPOTENT",
    },
  );
  if (!data.gift_card?.id) {
    // A 2xx with no card is a shape we cannot act on. Thrown as ambiguous, so
    // the orchestrator re-reads the GAN instead of assuming either outcome.
    throw new Error("Square did not return the registered gift card");
  }
  return toGiftCard(data.gift_card);
}

/** What a landed ACTIVATE tells the orchestrator: the activity id for the
 *  audit record, the card the money went onto, and the balance after it. */
export interface SquareGiftCardActivation {
  activityId: string;
  giftCardId: string;
  balanceMinor: number;
}

/** Durable proof that an ACTIVATE belongs to one Quadru transfer. The reference
 * lives on the activity, not the card, so recovery must read this endpoint
 * instead of inferring ownership from state and balance alone. */
export interface SquareGiftCardActivationEvidence {
  activityId: string;
  giftCardId: string;
  amountMinor: number;
  currencyCode: string | null;
}

/**
 * GET /v2/gift-cards/activities filtered to one card and ACTIVATE. Pages until
 * the transfer reference is found or Square proves the history is exhausted.
 * This is a read and is therefore safe for the shared retry policy to repeat.
 */
export async function findGiftCardActivationByReference(
  shop: string,
  giftCardId: string,
  referenceId: string,
): Promise<SquareGiftCardActivationEvidence | null> {
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({
      gift_card_id: giftCardId,
      type: "ACTIVATE",
      // Square's documented maximum for this endpoint. A larger value risks a
      // 400 on the one read recovery depends on; the cursor loop covers the
      // rest of the history.
      limit: "100",
    });
    if (cursor) params.set("cursor", cursor);
    const data = await squareFetch<ListGiftCardActivitiesResponse>(
      shop,
      `/v2/gift-cards/activities?${params.toString()}`,
      { method: "GET" },
      {
        surface: "INTERACTIVE",
        operation: "GET /v2/gift-cards/activities",
        idempotency: "READ",
      },
    );
    const activity = (data.gift_card_activities ?? []).find(
      (candidate) =>
        candidate.type === "ACTIVATE" &&
        candidate.activate_activity_details?.reference_id === referenceId,
    );
    if (activity?.id && activity.gift_card_id) {
      return {
        activityId: activity.id,
        giftCardId: activity.gift_card_id,
        amountMinor:
          activity.activate_activity_details?.amount_money?.amount ?? 0,
        currencyCode:
          activity.activate_activity_details?.amount_money?.currency ?? null,
      };
    }
    cursor = data.cursor?.trim() || null;
  } while (cursor);
  return null;
}

/**
 * POST /v2/gift-cards/activities type ACTIVATE without a Square order:
 * activate_activity_details carries amount_money + buyer_payment_instrument_ids
 * + reference_id (the transfer id).
 *
 * Square normally activates a card from one of its own orders. There is no
 * Square order here — the customer paid Shopify — so the activity states the
 * amount directly. buyer_payment_instrument_ids records HOW it was paid for,
 * and reference_id ties the activity back to our transfer row.
 * findGiftCardActivationByReference reads that activity during recovery, so an
 * ACTIVE card is never attributed from state and balance alone.
 *
 * As with the register above, `idempotencyKey` is derived from the ledger row
 * and is stable across attempts, so a resend cannot activate twice.
 */
export async function activateGiftCard(
  shop: string,
  input: {
    gan: string;
    locationId: string;
    amountMinor: number;
    currencyCode: string;
    referenceId: string;
    buyerPaymentInstrumentId: string;
    idempotencyKey: string;
  },
): Promise<SquareGiftCardActivation> {
  const data = await squareFetch<GiftCardActivityResponse>(
    shop,
    "/v2/gift-cards/activities",
    {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: input.idempotencyKey,
        gift_card_activity: {
          type: "ACTIVATE",
          location_id: input.locationId,
          gift_card_gan: input.gan,
          activate_activity_details: {
            amount_money: {
              amount: input.amountMinor,
              currency: input.currencyCode,
            },
            buyer_payment_instrument_ids: [input.buyerPaymentInstrumentId],
            reference_id: input.referenceId,
          },
        },
      }),
    },
    {
      surface: "INTERACTIVE",
      operation: "POST /v2/gift-cards/activities (ACTIVATE)",
      idempotency: "IDEMPOTENT",
    },
  );
  const activity = data.gift_card_activity;
  if (!activity?.id || !activity.gift_card_id) {
    // Same reasoning as the register: an unusable shape is ambiguous, and the
    // GAN read settles it. The message names no GAN.
    throw new Error("Square did not return the gift card activation");
  }
  return {
    activityId: activity.id,
    giftCardId: activity.gift_card_id,
    balanceMinor: activity.gift_card_balance_money?.amount ?? 0,
  };
}
