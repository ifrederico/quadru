// -----------------------------------------------------------------------
// shopify/gift-cards — the Shopify half of the gift-card transfer (V1:
// Shopify web card -> physical Square card).
//
// The counter flow is: find the customer's web card, debit its full balance,
// then load that amount onto a blank Square card. This module owns ONLY the
// Shopify side of that: the search, the single-card re-read, the debit, and
// the credit that rolls a failed transfer back. The state machine, the
// $2,000 compliance cap and every decision about what to do after a failure
// live in the orchestrator (app/.server/gift-card-transfer.ts).
//
// Money is handled in MINOR UNITS everywhere above this module, because a
// balance that travels as a decimal string invites float dust and a rounding
// argument at the counter. Shopify speaks decimal strings, so decimalToMinor
// and minorToDecimal are the only two places that conversion happens. V1
// assumes 2-decimal currencies; the pilot shops are US.
//
// TWO FAILURE CLASSES, and the whole rollback design depends on the split:
//   - ShopifyGiftCardUserError — Shopify answered and REFUSED. Nothing landed,
//     so the orchestrator can roll back (or fail) with certainty.
//   - a thrown Error / ShopifyReadError — the call did not produce an answer we
//     can trust (transport failure, timeout, a non-2xx, a top-level GraphQL
//     error). This is AMBIGUOUS: the write may or may not have landed. The
//     orchestrator resolves it by READING provider truth, never by resending.
//
// The mutations therefore run as NON_IDEMPOTENT. The shared policy will
// reschedule a THROTTLED attempt (the rate limiter rejected it before
// execution, so nothing landed), but it will never resend after an ambiguous
// outcome — a resent debit takes the money twice.
//
// NO @idempotent DIRECTIVE here, on purpose. The ProviderOperation ledger is
// the dedupe for this flow: beginResumableProviderOperation records the row
// before the send and resolves a terminal row without re-sending, which is the
// property a staff-driven resume needs. Adding a second, provider-side dedupe
// key would only give the flow two sources of truth to disagree.
//
// Every call runs on the INTERACTIVE surface: staff is at the counter with the
// customer in front of them, so no path here may sit through a long provider
// backoff.
//
// Scopes: read_gift_cards + write_gift_cards + write_gift_card_transactions
// (SHOPIFY_GIFT_CARD_SCOPES in ./access-scopes). The page gates all three
// scopes per shop. A call without them returns a top-level ACCESS_DENIED error,
// which isShopifyAccessDenied classifies from the thrown ShopifyReadError.
// -----------------------------------------------------------------------

import type { AdminGraphqlClient } from "../shopify-products";
import {
  runShopifyGraphql,
  runShopifyGraphqlRead,
  shopifyCallFailureMessage,
} from "./call";

/** One Shopify gift card, as every surface above this module sees it.
 *
 *  The full code is NEVER available: the Admin API exposes only `maskedCode`
 *  and `lastCharacters`, which is also all the audit record keeps. */
export interface ShopifyGiftCard {
  id: string; // gid://shopify/GiftCard/...
  lastCharacters: string;
  maskedCode: string;
  enabled: boolean;
  /** Minor units. V1 assumes 2-decimal currencies. */
  balanceMinor: number;
  currencyCode: string;
  createdAt: string; // ISO
}

/** Definitive Shopify rejection (userErrors): nothing landed. Distinct from a
 *  thrown transport/HTTP failure, which is AMBIGUOUS. */
export class ShopifyGiftCardUserError extends Error {
  /** The `userErrors[].code` values, in order. Codes do not drift the way the
   *  message does, so a caller that must branch reads these. */
  readonly codes: string[];

  constructor(message: string, codes: readonly string[] = []) {
    super(message);
    this.name = "ShopifyGiftCardUserError";
    this.codes = [...codes];
  }
}

interface GraphqlErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

interface GiftCardUserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

interface MoneyV2Node {
  amount?: string | null;
  currencyCode?: string | null;
}

interface GiftCardNode {
  id?: string | null;
  lastCharacters?: string | null;
  maskedCode?: string | null;
  enabled?: boolean | null;
  createdAt?: string | null;
  balance?: MoneyV2Node | null;
}

/** "50", "50.0", "50.00" -> 5000. Math.round guards the float dust that
 *  `Number("0.29") * 100` produces (28.999999999999996), because a cent lost
 *  here is a cent the customer does not get on the physical card. */
export function decimalToMinor(amount: string): number {
  const parsed = Number(amount);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Shopify returned an unreadable amount: ${amount}`);
  }
  return Math.round(parsed * 100);
}

/** 5000 -> "50.00" — the decimal string Shopify's MoneyInput wants. */
export function minorToDecimal(amountMinor: number): string {
  return (amountMinor / 100).toFixed(2);
}

/** Project one Shopify gift card node, defaulting every absent field. A card
 *  with no balance object reads as zero, which is what a fully spent card is. */
function toGiftCard(node: GiftCardNode): ShopifyGiftCard {
  return {
    id: node.id ?? "",
    lastCharacters: node.lastCharacters ?? "",
    maskedCode: node.maskedCode ?? "",
    enabled: node.enabled ?? false,
    balanceMinor: decimalToMinor(node.balance?.amount ?? "0"),
    currencyCode: node.balance?.currencyCode ?? "",
    createdAt: node.createdAt ?? "",
  };
}

const GIFT_CARDS_QUERY = `#graphql
  query QuadruGiftCards($query: String!) {
    giftCards(first: 20, query: $query, sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        lastCharacters
        maskedCode
        enabled
        createdAt
        balance {
          amount
          currencyCode
        }
      }
    }
  }
`;

interface GiftCardsResponseBody {
  data?: { giftCards?: { nodes?: GiftCardNode[] | null } | null };
  errors?: GraphqlErrorEntry[];
}

/**
 * Find the customer's card. `query` goes to Shopify's own search, which
 * matches gift-card codes case-insensitively — the API never exposes the full
 * code, so the last characters the customer reads out are the whole handle
 * staff has to search with.
 *
 * Newest first, capped at 20: this is a counter lookup, not a report.
 */
export async function findGiftCards(
  admin: AdminGraphqlClient,
  shop: string,
  query: string,
): Promise<ShopifyGiftCard[]> {
  const json = await runShopifyGraphqlRead<GiftCardsResponseBody>({
    admin,
    query: GIFT_CARDS_QUERY,
    variables: { query },
    operation: "giftCards",
    shop,
    surface: "INTERACTIVE",
    failureLabel: "Shopify gift card search",
  });
  if (json.errors?.length) {
    throw new Error(
      `Shopify gift card search failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  return (json.data?.giftCards?.nodes ?? []).map(toGiftCard);
}

const GIFT_CARD_QUERY = `#graphql
  query QuadruGiftCard($id: ID!) {
    giftCard(id: $id) {
      id
      lastCharacters
      maskedCode
      enabled
      createdAt
      balance {
        amount
        currencyCode
      }
    }
  }
`;

interface GiftCardResponseBody {
  data?: { giftCard?: GiftCardNode | null };
  errors?: GraphqlErrorEntry[];
}

/**
 * Re-read ONE card by id. This is the freshness gate before a transfer and the
 * truth read after an ambiguous debit: the customer can spend the web card
 * online between the confirm screen and the send, so the balance is always
 * read again rather than carried forward from the search.
 *
 * A card Shopify does not know returns null. A failed READ still THROWS — an
 * unreachable Shopify must never be mistaken for a missing card.
 */
export async function getGiftCard(
  admin: AdminGraphqlClient,
  shop: string,
  id: string,
): Promise<ShopifyGiftCard | null> {
  const json = await runShopifyGraphqlRead<GiftCardResponseBody>({
    admin,
    query: GIFT_CARD_QUERY,
    variables: { id },
    operation: "giftCard",
    shop,
    surface: "INTERACTIVE",
    failureLabel: "Shopify gift card lookup",
  });
  if (json.errors?.length) {
    throw new Error(
      `Shopify gift card lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  const node = json.data?.giftCard;
  return node ? toGiftCard(node) : null;
}

const GIFT_CARD_TRANSACTIONS_QUERY = `#graphql
  query QuadruGiftCardTransactions($id: ID!) {
    giftCard(id: $id) {
      id
      transactions(first: 100) {
        nodes {
          __typename
          id
          note
          processedAt
          amount {
            amount
            currencyCode
          }
        }
      }
    }
  }
`;

interface GiftCardTransactionNodeRaw {
  __typename?: string;
  id?: string | null;
  note?: string | null;
  processedAt?: string | null;
  amount?: MoneyV2Node | null;
}

interface GiftCardTransactionsResponseBody {
  data?: {
    giftCard?: {
      transactions?: { nodes?: GiftCardTransactionNodeRaw[] | null } | null;
    } | null;
  };
  errors?: GraphqlErrorEntry[];
}

/** One entry of a card's transaction history, reduced to what the debit-proof
 *  read needs: which way the money moved, how much, and the note the writer
 *  attached. Kind comes off the concrete type name, so an unrecognized
 *  transaction class reads as OTHER rather than being miscounted. */
export interface GiftCardTransactionSummary {
  id: string;
  kind: "DEBIT" | "CREDIT" | "OTHER";
  amountMinor: number;
  note: string | null;
}

/** How the transaction history is answered. `complete` is the load-bearing bit:
 *  the read requests the first 100 entries, so "our transaction is absent" is
 *  only PROOF of absence when the whole history fit in the page. */
export interface GiftCardTransactionHistory {
  transactions: GiftCardTransactionSummary[];
  complete: boolean;
}

const GIFT_CARD_TRANSACTIONS_PAGE = 100;

/**
 * Read a card's transaction history. This is the debit-proof read: every debit
 * this app sends carries a note naming the transfer id, so the orchestrator
 * answers "did OUR debit land?" by finding that note here — a bare balance
 * cannot tell our debit apart from the customer spending the card online in
 * the same window (the plan's confirm-to-execute race).
 *
 * A card Shopify does not know returns an empty, complete history. A failed
 * READ still throws.
 */
export async function listGiftCardTransactions(
  admin: AdminGraphqlClient,
  shop: string,
  giftCardId: string,
): Promise<GiftCardTransactionHistory> {
  const json = await runShopifyGraphqlRead<GiftCardTransactionsResponseBody>({
    admin,
    query: GIFT_CARD_TRANSACTIONS_QUERY,
    variables: { id: giftCardId },
    operation: "giftCardTransactions",
    shop,
    surface: "INTERACTIVE",
    failureLabel: "Shopify gift card transaction lookup",
  });
  if (json.errors?.length) {
    throw new Error(
      `Shopify gift card transaction lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  const nodes = json.data?.giftCard?.transactions?.nodes ?? [];
  return {
    transactions: nodes.map((node) => ({
      id: node.id ?? "",
      kind:
        node.__typename === "GiftCardDebitTransaction"
          ? "DEBIT"
          : node.__typename === "GiftCardCreditTransaction"
            ? "CREDIT"
            : "OTHER",
      amountMinor: decimalToMinor(node.amount?.amount ?? "0"),
      note: node.note ?? null,
    })),
    complete: nodes.length < GIFT_CARD_TRANSACTIONS_PAGE,
  };
}

/** What a landed debit or credit tells the orchestrator: the provider
 *  transaction id for the audit record, and the card's balance AFTER the
 *  adjustment. */
export interface GiftCardAdjustmentResult {
  transactionId: string | null;
  balanceMinor: number;
  currencyCode: string;
}

interface GiftCardTransactionNode {
  id?: string | null;
  giftCard?: GiftCardNode | null;
}

interface GiftCardAdjustmentPayload {
  userErrors?: GiftCardUserError[] | null;
}

interface GiftCardDebitResponseBody {
  data?: {
    giftCardDebit?:
      | (GiftCardAdjustmentPayload & {
          giftCardDebitTransaction?: GiftCardTransactionNode | null;
        })
      | null;
  };
  errors?: GraphqlErrorEntry[];
}

interface GiftCardCreditResponseBody {
  data?: {
    giftCardCredit?:
      | (GiftCardAdjustmentPayload & {
          giftCardCreditTransaction?: GiftCardTransactionNode | null;
        })
      | null;
  };
  errors?: GraphqlErrorEntry[];
}

const GIFT_CARD_DEBIT_MUTATION = `#graphql
  mutation QuadruGiftCardDebit($id: ID!, $debitInput: GiftCardDebitInput!) {
    giftCardDebit(id: $id, debitInput: $debitInput) {
      giftCardDebitTransaction {
        id
        giftCard {
          id
          balance {
            amount
            currencyCode
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const GIFT_CARD_CREDIT_MUTATION = `#graphql
  mutation QuadruGiftCardCredit($id: ID!, $creditInput: GiftCardCreditInput!) {
    giftCardCredit(id: $id, creditInput: $creditInput) {
      giftCardCreditTransaction {
        id
        giftCard {
          id
          balance {
            amount
            currencyCode
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

/**
 * Send one gift-card adjustment mutation and hand back the parsed body.
 *
 * Everything that did not produce a trustworthy answer THROWS, and the thrown
 * message is the only thing that changes between the debit and the credit. The
 * order of the guards is the same one every write in this repo uses: no final
 * attempt, a non-2xx, an unparseable body, then top-level GraphQL errors. Each
 * of those is AMBIGUOUS by construction — the request may have landed — so the
 * orchestrator must read the card before it acts on the failure.
 */
async function runGiftCardAdjustment<Body>(
  admin: AdminGraphqlClient,
  shop: string,
  input: {
    query: string;
    variables: Record<string, unknown>;
    operation: string;
    failureLabel: string;
  },
): Promise<Body> {
  // NON_IDEMPOTENT: a resent debit takes the money twice and a resent credit
  // gives it back twice. A THROTTLED attempt is still rescheduled by the shared
  // policy, because the rate limiter rejects a request before it executes.
  const { result, last } = await runShopifyGraphql({
    admin,
    query: input.query,
    variables: input.variables,
    operation: input.operation,
    shop,
    idempotency: "NON_IDEMPOTENT",
    surface: "INTERACTIVE",
  });

  if (!last) {
    throw new Error(
      `${input.failureLabel} failed (${shopifyCallFailureMessage(result)})`,
    );
  }
  if (!last.ok) {
    throw new Error(`${input.failureLabel} failed (HTTP ${last.status})`);
  }
  if (last.parseError) {
    throw new Error(`${input.failureLabel} failed (${last.parseError})`);
  }

  const json = (last.json ?? {}) as Body & { errors?: GraphqlErrorEntry[] };
  if (json.errors?.length) {
    // Includes ACCESS_DENIED (the shop has not granted the protected scopes).
    // Still thrown as ambiguous: a permission refusal and a Shopify-side error
    // arrive in the same envelope, and only a read can tell them apart.
    throw new Error(
      `${input.failureLabel} failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  return json;
}

/** Turn a userErrors array into the DEFINITIVE rejection, or return. */
function throwOnUserErrors(
  label: string,
  userErrors: GiftCardUserError[] | null | undefined,
): void {
  const errors = userErrors ?? [];
  if (errors.length === 0) return;
  throw new ShopifyGiftCardUserError(
    `${label}: ${errors
      .map((error) => error.message)
      .filter(Boolean)
      .join("; ")}`,
    errors
      .map((error) => error.code ?? "")
      .filter((code): code is string => code.length > 0),
  );
}

/** The adjustment result, read off the transaction the mutation returned. A
 *  payload with no transaction is treated as ambiguous: Shopify reported no
 *  userErrors, so something may well have landed, and only a re-read settles
 *  it. */
function toAdjustmentResult(
  label: string,
  transaction: GiftCardTransactionNode | null | undefined,
): GiftCardAdjustmentResult {
  if (!transaction) {
    throw new Error(`${label} returned no transaction`);
  }
  const balance = transaction.giftCard?.balance;
  return {
    transactionId: transaction.id ?? null,
    balanceMinor: decimalToMinor(balance?.amount ?? "0"),
    currencyCode: balance?.currencyCode ?? "",
  };
}

/**
 * Take an amount OFF the web card. Step 3 of a transfer, and the only step
 * that moves the customer's money before Square is touched.
 */
export async function debitGiftCard(
  admin: AdminGraphqlClient,
  shop: string,
  input: {
    giftCardId: string;
    amountMinor: number;
    currencyCode: string;
    note?: string;
  },
): Promise<GiftCardAdjustmentResult> {
  const json = await runGiftCardAdjustment<GiftCardDebitResponseBody>(
    admin,
    shop,
    {
      query: GIFT_CARD_DEBIT_MUTATION,
      variables: {
        id: input.giftCardId,
        debitInput: {
          debitAmount: {
            amount: minorToDecimal(input.amountMinor),
            currencyCode: input.currencyCode,
          },
          ...(input.note ? { note: input.note } : {}),
        },
      },
      operation: "giftCardDebit",
      failureLabel: "Shopify gift card debit",
    },
  );
  throwOnUserErrors(
    "Shopify refused the gift card debit",
    json.data?.giftCardDebit?.userErrors,
  );
  return toAdjustmentResult(
    "Shopify gift card debit",
    json.data?.giftCardDebit?.giftCardDebitTransaction,
  );
}

/**
 * Put an amount BACK on the web card. This is the rollback primitive: the
 * transfer never deactivates a card, so a card left at zero stays creditable.
 *
 * The orchestrator must resolve an ambiguous Square activation BEFORE it calls
 * this. A landed activation plus a credit pays the customer twice.
 */
export async function creditGiftCard(
  admin: AdminGraphqlClient,
  shop: string,
  input: {
    giftCardId: string;
    amountMinor: number;
    currencyCode: string;
    note?: string;
  },
): Promise<GiftCardAdjustmentResult> {
  const json = await runGiftCardAdjustment<GiftCardCreditResponseBody>(
    admin,
    shop,
    {
      query: GIFT_CARD_CREDIT_MUTATION,
      variables: {
        id: input.giftCardId,
        creditInput: {
          creditAmount: {
            amount: minorToDecimal(input.amountMinor),
            currencyCode: input.currencyCode,
          },
          ...(input.note ? { note: input.note } : {}),
        },
      },
      operation: "giftCardCredit",
      failureLabel: "Shopify gift card credit",
    },
  );
  throwOnUserErrors(
    "Shopify refused the gift card credit",
    json.data?.giftCardCredit?.userErrors,
  );
  return toAdjustmentResult(
    "Shopify gift card credit",
    json.data?.giftCardCredit?.giftCardCreditTransaction,
  );
}
