// -----------------------------------------------------------------------
// Gift-card transfer orchestrator: the full remaining balance of a Shopify web
// gift card moves onto a physical Square card at the counter.
//
// The merchant does this by hand today: read the web balance, load a Square
// card, zero the web card. Three provider writes, no record, no recovery. This
// module makes it one action with a durable audit row (GiftCardTransfer) and
// four ledgered steps:
//
//   gct:{id}:debit           Shopify giftCardDebit  — PENDING  -> DEBITED
//   gct:{id}:square-create   Square  POST gift-cards (only when the GAN is new)
//   gct:{id}:square-activate Square  ACTIVATE       — DEBITED  -> COMPLETED
//   gct:{id}:credit          Shopify giftCardCredit — DEBITED  -> ROLLED_BACK
//
// Every step goes through beginResumableProviderOperation (see
// ./provider-operation-ledger.ts): the intent row commits BEFORE the provider
// call, and a row that is already terminal resolves with NO re-send. That is
// what makes staff-driven Resume safe — a step that landed is never sent twice.
//
// Three rules carry the money safety of this file:
//  1. Nothing moves on a guess. Every ambiguous outcome (a thrown transport or
//     timeout, never an ordinary rejection) is checkpointed RECONCILING and then
//     resolved by READING provider truth — the Shopify balance, or the Square
//     card behind the GAN.
//  2. NEVER credit the Shopify card while a Square activation is ambiguous. A
//     landed activation plus a credit pays the customer twice. The credit runs
//     only after a read proves the activation did not land.
//  3. Every GiftCardTransfer status change is a guarded updateMany
//     (`status: { in: allowedFrom }`, count must be 1), the same reasoning as
//     transitionProviderOperation in the ledger: a race must never overwrite a
//     terminal state. A guard that matches zero rows means another worker got
//     there first; we re-read and report the winner instead of writing.
//
// The full gift-card number (GAN) is a bearer credential. It is encrypted at
// rest with the Square token cipher, and only its last 4 digits ever reach a
// log line, an error, a merchant message, or a ledger request body.
// -----------------------------------------------------------------------

import crypto from "node:crypto";

import { Prisma } from "@prisma/client";

import prisma from "../db.server";
import { describeThrownSync } from "./error-detail";
import {
  beginResumableProviderOperation,
  finalizeProviderOperationVerified,
  markProviderOperationError,
  markProviderOperationReconciling,
  markProviderOperationSuccess,
  ProviderOperationTransitionConflictError,
  type ProviderName,
  type ProviderOperationHandle,
} from "./provider-operation-ledger";
import { getShopSettings } from "./shop-settings";
import type { AdminGraphqlClient } from "./shopify-products";
import {
  creditGiftCard,
  debitGiftCard,
  findGiftCards,
  getGiftCard,
  listGiftCardTransactions,
  minorToDecimal,
  ShopifyGiftCardUserError,
  type GiftCardTransactionHistory,
  type ShopifyGiftCard,
} from "./shopify/gift-cards";
import { SquareApiError } from "./square/client";
import { decryptToken, encryptToken } from "./square/crypto";
import {
  activateGiftCard,
  createPhysicalGiftCard,
  findGiftCardActivationByReference,
  retrieveGiftCardFromGan,
  type SquareGiftCardActivationEvidence,
  type SquareGiftCard,
} from "./square/gift-cards";

// -----------------------------------------------------------------------
// Public shapes
// -----------------------------------------------------------------------

/** GiftCardTransfer.status. A String column, so V2 states need no migration.
 *  PENDING/DEBITED/NEEDS_ATTENTION are the non-terminal states; the transfer
 *  page offers Resume and Roll back for them. */
export type GiftCardTransferStatus =
  | "PENDING"
  | "DEBITED"
  | "COMPLETED"
  | "FAILED"
  | "ROLLED_BACK"
  | "NEEDS_ATTENTION";

/** One transfer as the route renders it. Dates are ISO strings because the
 *  loader/action serializes them; no full card code and no full GAN. */
export interface GiftCardTransferView {
  id: string;
  status: GiftCardTransferStatus;
  amountMinor: number;
  currencyCode: string;
  shopifyMaskedCode: string;
  shopifyLastCharacters: string;
  squareGanLast4: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** The answer to one merchant action. `ok` means the action did what the
 *  merchant asked: COMPLETED for execute/resume, ROLLED_BACK for a rollback.
 *  Everything else is `false` — including a refusal before any row exists, when
 *  `transfer` is null. `message` is always safe to show. */
export interface TransferResult {
  ok: boolean;
  message: string;
  transfer: GiftCardTransferView | null;
}

// -----------------------------------------------------------------------
// Policy constants
// -----------------------------------------------------------------------

/** Shopify matches gift card codes case-insensitively on a substring, so a
 *  short query scans the whole card list. Enforced on the server, not only in
 *  the input. */
const MIN_SEARCH_CHARACTERS = 4;

/** Square's compliance cap for a gift card balance is $2,000. V1 pilots are US
 *  shops, so the cap is applied as 200000 minor units of a 2-decimal currency.
 *  A currency outside the list below is refused rather than converted. */
const MAX_TRANSFER_AMOUNT_MINOR = 200_000;
const SUPPORTED_CURRENCIES: readonly string[] = ["USD", "CAD", "AUD"];

/** A scanner emits the digits printed on the card. Square GANs are 13 to 19
 *  digits (Square's own stock starts 778273). */
const MIN_GAN_DIGITS = 13;
const MAX_GAN_DIGITS = 19;

/** A transfer that is still non-terminal after this long is stuck: staff see it
 *  in the attention banner with Resume and Roll back. */
const ATTENTION_AGE_MS = 15 * 60 * 1000;
/** An action normally finishes in seconds. A lease makes a process crash
 * recoverable while keeping overlapping Resume/Roll back calls exclusive. */
const ACTION_CLAIM_LEASE_MS = 15 * 60 * 1000;

const NON_TERMINAL_STATUSES: readonly GiftCardTransferStatus[] = [
  "PENDING",
  "DEBITED",
  "NEEDS_ATTENTION",
];

/** The debit step may fire from a fresh row, and again from a stuck row that
 *  staff resumed. */
const BEFORE_DEBIT: readonly GiftCardTransferStatus[] = [
  "PENDING",
  "NEEDS_ATTENTION",
];

/** The Square steps and the credit only ever finish a debited transfer. */
const AFTER_DEBIT: readonly GiftCardTransferStatus[] = [
  "DEBITED",
  "NEEDS_ATTENTION",
];

/** Square's sandbox holds no physical card stock, so a sandbox GAN is a made-up
 *  number and must be registered with ganSource OTHER. Production registers real
 *  Square stock, which is SQUARE. */
const GAN_SOURCE: "SQUARE" | "OTHER" =
  process.env.SQUARE_ENVIRONMENT === "sandbox" ? "OTHER" : "SQUARE";

// -----------------------------------------------------------------------
// Merchant-facing strings. Short, imperative, and free of card numbers.
// -----------------------------------------------------------------------

const MSG = {
  searchTooShort: `Enter at least ${MIN_SEARCH_CHARACTERS} characters of the gift card code.`,
  searchFailed: "Shopify did not answer the search. Try again.",
  cardMissing: "This gift card is no longer available.",
  cardDisabled: "This gift card is disabled. Use an active card.",
  cardEmpty: "This gift card has no balance to transfer.",
  cardUnreadable: "Shopify did not answer. Try again.",
  currencyUnsupported: "Transfers support USD, CAD, and AUD only.",
  amountOverCap: "The balance is over the 2,000 limit for a Square gift card.",
  ganFormat: `Scan the Square card again. The number must be ${MIN_GAN_DIGITS} to ${MAX_GAN_DIGITS} digits.`,
  ganUnreadable: "Square did not answer. Try again.",
  ganActive: "This Square card is already active. Use a new card.",
  ganCurrency: "This Square card uses a different currency.",
  transferInFlight: "A transfer for this gift card is already running.",
  noLocation: "Choose a Square location in Settings before you transfer.",
  noToken: "Start again from the card search.",
  notFound: "This transfer is not on this shop.",
  ganLost:
    "The Square card number is unreadable. Finish this transfer by hand.",
  balanceMoved: "The Shopify balance changed. Check both cards.",
  nothingDebited:
    "The Shopify card still holds its balance. There is nothing to restore.",
  rollbackUnavailable: "Roll back is not available for this transfer.",
  rollbackAfterActivation:
    "The money is on the Square card. Use Resume to finish this transfer.",
  rollbackAmbiguous: "Square did not answer. Try Roll back again.",
  squareCardInUse:
    "This Square card is active with another balance. Check it by hand.",
  resumeUnavailable: "Resume is not available for this transfer.",
  actionInFlight:
    "Another transfer action is already running. Try again shortly.",
} as const;

/** Provider errors can echo request fields. Bound the stored detail and redact
 * any card-number-shaped sequence before it reaches the database or UI. */
function safeErrorDetail(error: unknown): string {
  return describeThrownSync(error)
    .replace(/\b\d{13,19}\b/g, "[REDACTED CARD NUMBER]")
    .slice(0, 1_000);
}

// -----------------------------------------------------------------------
// The transfer row
// -----------------------------------------------------------------------

const TRANSFER_SELECT = {
  id: true,
  shop: true,
  status: true,
  amountMinor: true,
  currencyCode: true,
  shopifyGiftCardId: true,
  shopifyMaskedCode: true,
  shopifyLastCharacters: true,
  shopifyDebitTransactionId: true,
  shopifyCreditTransactionId: true,
  squareGanEncrypted: true,
  squareGanFingerprint: true,
  squareGanLast4: true,
  squareGiftCardId: true,
  squareActivityId: true,
  operationAction: true,
  operationClaimId: true,
  operationClaimedAt: true,
  error: true,
  createdAt: true,
  completedAt: true,
};

/** The columns this module reads. Kept as an interface rather than a generated
 *  payload type so the in-memory row a transition returns has one shape. */
interface TransferRow {
  id: string;
  shop: string;
  status: string;
  amountMinor: number;
  currencyCode: string;
  shopifyGiftCardId: string;
  shopifyMaskedCode: string;
  shopifyLastCharacters: string;
  shopifyDebitTransactionId: string | null;
  shopifyCreditTransactionId: string | null;
  squareGanEncrypted: string | null;
  squareGanFingerprint: string | null;
  squareGanLast4: string | null;
  squareGiftCardId: string | null;
  squareActivityId: string | null;
  operationAction: string | null;
  operationClaimId: string | null;
  operationClaimedAt: Date | null;
  error: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

/** The fields a status transition may write beside `status`. */
type TransferPatch = Partial<
  Pick<
    TransferRow,
    | "shopifyDebitTransactionId"
    | "shopifyCreditTransactionId"
    | "squareGiftCardId"
    | "squareActivityId"
    | "squareGanEncrypted"
    | "squareGanFingerprint"
    | "operationAction"
    | "operationClaimId"
    | "operationClaimedAt"
    | "error"
    | "completedAt"
  >
>;

/** One finished internal step: the row as it now stands, plus what to tell the
 *  merchant. */
interface Settled {
  row: TransferRow;
  ok: boolean;
  message: string;
}

function toView(row: TransferRow): GiftCardTransferView {
  return {
    id: row.id,
    status: row.status as GiftCardTransferStatus,
    amountMinor: row.amountMinor,
    currencyCode: row.currencyCode,
    shopifyMaskedCode: row.shopifyMaskedCode,
    shopifyLastCharacters: row.shopifyLastCharacters,
    squareGanLast4: row.squareGanLast4,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

function amountText(row: TransferRow): string {
  return `${minorToDecimal(row.amountMinor)} ${row.currencyCode}`;
}

/** One sentence for the row's current status. Used whenever we report a state we
 *  did not just create — a double submit, or a guarded transition that lost. */
function describeStatus(row: TransferRow): string {
  switch (row.status) {
    case "COMPLETED":
      return row.squareGanLast4
        ? `Transfer complete. ${amountText(row)} is on the Square card ending ${row.squareGanLast4}.`
        : `Transfer complete. ${amountText(row)} is on the Square card.`;
    case "FAILED":
      return "Transfer failed. The Shopify card is unchanged.";
    case "ROLLED_BACK":
      return "Transfer failed. The Shopify balance is restored.";
    case "NEEDS_ATTENTION":
      return "This transfer needs attention. Check both cards.";
    case "DEBITED":
      return "Transfer running. The Shopify card is already debited.";
    default:
      return "Transfer running. Refresh to see the result.";
  }
}

function settled(row: TransferRow, ok: boolean, message?: string): Settled {
  return { row, ok, message: message ?? describeStatus(row) };
}

/** A guarded transition that matched zero rows: another worker owns this
 *  transfer now. Report the WINNER's state and write nothing more. */
function lostRace(row: TransferRow): Settled {
  return settled(row, row.status === "COMPLETED");
}

function toResult(result: Settled): TransferResult {
  return {
    ok: result.ok,
    message: result.message,
    transfer: toView(result.row),
  };
}

function refuse(message: string, row?: TransferRow): TransferResult {
  return { ok: false, message, transfer: row ? toView(row) : null };
}

// -----------------------------------------------------------------------
// Guarded status transitions
// -----------------------------------------------------------------------

/**
 * Move one transfer to `to`, but ONLY from `allowedFrom`. The guard lives in the
 * where clause, so two workers racing the same transfer cannot both write: the
 * loser matches zero rows. On a zero match we re-read and return the WINNER's
 * row untouched — the caller then reports that state instead of continuing, the
 * same reasoning transitionProviderOperation applies to the ledger.
 *
 * `fired` tells the caller which happened. A caller must never treat a lost
 * transition as progress: the winner may have moved the row to a terminal state.
 */
async function transitionTransfer(
  row: TransferRow,
  allowedFrom: readonly GiftCardTransferStatus[],
  to: GiftCardTransferStatus,
  patch: TransferPatch = {},
): Promise<{ fired: boolean; row: TransferRow }> {
  const result = await prisma.giftCardTransfer.updateMany({
    where: { id: row.id, shop: row.shop, status: { in: [...allowedFrom] } },
    data: { status: to, ...patch },
  });
  if (result.count === 1) {
    return { fired: true, row: { ...row, status: to, ...patch } };
  }
  const winner = await loadTransfer(row.shop, row.id);
  return { fired: false, row: winner ?? row };
}

async function loadTransfer(
  shop: string,
  transferId: string,
): Promise<TransferRow | null> {
  const row = await prisma.giftCardTransfer.findFirst({
    where: { id: transferId, shop },
    select: TRANSFER_SELECT,
  });
  return (row as TransferRow | null) ?? null;
}

type TransferAction = "EXECUTE" | "RESUME" | "ROLLBACK";

/** Atomically own one transfer before any recovery provider call. A live claim
 * makes every competing action lose; a claim from a crashed process can be
 * reclaimed after the lease.
 *
 * The lease is exclusivity, not a fence. A worker that stalls PAST the lease
 * and then wakes cannot be stopped from finishing a provider write it already
 * started — re-checking the claim before each write would only narrow that
 * window, not close it, because neither provider verifies a fencing token on
 * the write itself. What bounds the damage instead: the ledger never re-sends
 * a step that landed, every transfer write is a guarded transition the stale
 * worker loses, and the rollback credit demands activation evidence first.
 * The residual exposure needs an INTERACTIVE provider call stalled past
 * ACTION_CLAIM_LEASE_MS that then completes, which the shared clients'
 * timeouts do not allow. */
async function claimTransferAction(
  row: TransferRow,
  action: TransferAction,
): Promise<{ claimed: boolean; row: TransferRow }> {
  const claimId = crypto.randomUUID();
  const claimedAt = new Date();
  const expiredBefore = new Date(claimedAt.getTime() - ACTION_CLAIM_LEASE_MS);
  const result = await prisma.giftCardTransfer.updateMany({
    where: {
      id: row.id,
      shop: row.shop,
      status: { in: [...NON_TERMINAL_STATUSES] },
      OR: [
        { operationClaimId: null },
        { operationClaimedAt: null },
        { operationClaimedAt: { lt: expiredBefore } },
      ],
    },
    data: {
      operationAction: action,
      operationClaimId: claimId,
      operationClaimedAt: claimedAt,
    },
  });
  if (result.count === 1) {
    return {
      claimed: true,
      row: {
        ...row,
        operationAction: action,
        operationClaimId: claimId,
        operationClaimedAt: claimedAt,
      },
    };
  }
  return {
    claimed: false,
    row: (await loadTransfer(row.shop, row.id)) ?? row,
  };
}

async function releaseTransferClaim(row: TransferRow): Promise<void> {
  if (!row.operationClaimId) return;
  await prisma.giftCardTransfer.updateMany({
    where: {
      id: row.id,
      shop: row.shop,
      operationClaimId: row.operationClaimId,
    },
    data: {
      operationAction: null,
      operationClaimId: null,
      operationClaimedAt: null,
    },
  });
}

/** Terminal rows keep the audit identifiers and last four digits, but no longer
 * need the bearer GAN or its collision fingerprint. */
function terminalPatch(): Pick<
  TransferPatch,
  | "squareGanEncrypted"
  | "squareGanFingerprint"
  | "operationAction"
  | "operationClaimId"
  | "operationClaimedAt"
> {
  return {
    squareGanEncrypted: null,
    squareGanFingerprint: null,
    operationAction: null,
    operationClaimId: null,
    operationClaimedAt: null,
  };
}

// -----------------------------------------------------------------------
// Ledger steps
// -----------------------------------------------------------------------

type TransferStep = "debit" | "square-create" | "square-activate" | "credit";

type LedgerStep =
  | {
      kind: "SEND";
      handle: ProviderOperationHandle;
      idempotencyKey: string;
      isReplay: boolean;
    }
  | {
      kind: "TERMINAL";
      landed: boolean;
      reconciliationResult: unknown;
      providerResponseId: string | null;
    };

/**
 * Commit the intent for one step and say whether to send it.
 *
 * SEND means this call claimed a sendable row; the provider call may go out.
 * TERMINAL means the key already resolved on an earlier attempt: `landed` is
 * true for SUCCESS (a clean provider answer) and VERIFIED (a read proved it),
 * false for every non-landing terminal. Nothing is re-sent either way.
 *
 * The stored requestBody is a REDACTED description of the call, not the bytes on
 * the wire: a Square gift-card body carries the full GAN, and that credential
 * must not sit in plaintext in ProviderOperation. This flow never replays from
 * the stored body — it rebuilds every parameter from the transfer row and the
 * encrypted GAN — so the body serves only the operator reading the ledger.
 */
async function beginStep(input: {
  provider: ProviderName;
  operation: string;
  step: TransferStep;
  transferId: string;
  shop: string;
  requestBody: Record<string, unknown>;
}): Promise<LedgerStep> {
  const begin = await beginResumableProviderOperation({
    provider: input.provider,
    direction: "GIFT_CARD_TRANSFER",
    operation: input.operation,
    idempotencyKey: `gct:${input.transferId}:${input.step}`,
    sourceEventId: input.transferId,
    shop: input.shop,
    requestBody: JSON.stringify(input.requestBody),
  });
  if (begin.kind === "SEND") {
    return {
      kind: "SEND",
      handle: begin.execution.handle,
      idempotencyKey: begin.execution.idempotencyKey,
      isReplay: begin.execution.isReplay,
    };
  }
  return {
    kind: "TERMINAL",
    landed: begin.status === "SUCCESS" || begin.status === "VERIFIED",
    reconciliationResult: begin.reconciliationResult,
    providerResponseId: begin.providerResponseId,
  };
}

/** Read one string a previous attempt recorded on the ledger row, so a resumed
 *  step keeps the provider id it already learned. */
function recorded(result: unknown, key: string): string | null {
  const value = (result as Record<string, unknown> | null)?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function recordedStepId(
  step: Extract<LedgerStep, { kind: "TERMINAL" }>,
  key: string,
): string | null {
  return recorded(step.reconciliationResult, key) ?? step.providerResponseId;
}

/** The shared Square client retries these statuses because the server can have
 * committed the request before the response failed. They are not refusals. */
function isAmbiguousSquareError(error: unknown): boolean {
  return (
    error instanceof SquareApiError &&
    (error.status === 408 || error.status === 425 || error.status >= 500)
  );
}

/**
 * Run one strict ledger transition and swallow ONLY a transition conflict.
 *
 * A conflict means a concurrent worker already finished this step; the winner's
 * terminal row is intact and re-reading resolves it, so the merchant must never
 * see that race as an error. Any other failure is a real database fault and
 * propagates — the transfer row writes would fail as well, and a stuck
 * non-terminal transfer surfaces in the attention list.
 */
async function settleLedger(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ProviderOperationTransitionConflictError) return;
    throw error;
  }
}

// -----------------------------------------------------------------------
// Provider reads
// -----------------------------------------------------------------------

/** A Square card read that separates "no such card" from "we could not ask".
 *  The difference decides whether a credit is safe, so it is never collapsed. */
type SquareRead =
  | { kind: "READ"; card: SquareGiftCard | null }
  | { kind: "UNREADABLE"; message: string };

async function readSquareCard(shop: string, gan: string): Promise<SquareRead> {
  try {
    return { kind: "READ", card: await retrieveGiftCardFromGan(shop, gan) };
  } catch (error) {
    return { kind: "UNREADABLE", message: safeErrorDetail(error) };
  }
}

type ShopifyRead =
  | { kind: "READ"; card: ShopifyGiftCard | null }
  | { kind: "UNREADABLE"; message: string };

async function readShopifyCard(
  admin: AdminGraphqlClient,
  shop: string,
  giftCardId: string,
): Promise<ShopifyRead> {
  try {
    return { kind: "READ", card: await getGiftCard(admin, shop, giftCardId) };
  } catch (error) {
    return { kind: "UNREADABLE", message: safeErrorDetail(error) };
  }
}

/** Proof that OUR debit landed, read from the card's transaction history. The
 *  debit note names the transfer id, which a bare balance cannot do: the
 *  customer spending the exact remaining balance online in the same window
 *  leaves the same zero balance (the plan's confirm-to-execute race), and only
 *  one of those two stories may continue to the Square side.
 *
 *  FOUND carries the provider transaction id. ABSENT is real proof of absence:
 *  the read answered, the history fit in one page, and no debit names this
 *  transfer. UNREADABLE covers a failed read AND a history too long to prove a
 *  negative from one page — both mean "do not act on a guess". */
type DebitEvidence =
  | { kind: "FOUND"; transactionId: string }
  | { kind: "ABSENT" }
  | { kind: "UNREADABLE"; message: string };

async function findDebitEvidence(
  admin: AdminGraphqlClient,
  shop: string,
  row: TransferRow,
): Promise<DebitEvidence> {
  let history: GiftCardTransactionHistory;
  try {
    history = await listGiftCardTransactions(
      admin,
      shop,
      row.shopifyGiftCardId,
    );
  } catch (error) {
    return { kind: "UNREADABLE", message: safeErrorDetail(error) };
  }
  const ours = history.transactions.find(
    (transaction) =>
      transaction.kind === "DEBIT" &&
      transaction.note !== null &&
      transaction.note.includes(row.id),
  );
  if (ours) return { kind: "FOUND", transactionId: ours.id };
  if (!history.complete) {
    return {
      kind: "UNREADABLE",
      message: "The card has more transactions than one read returns.",
    };
  }
  return { kind: "ABSENT" };
}

type CreditEvidence =
  | { kind: "FOUND"; transactionId: string }
  | { kind: "ABSENT" }
  | { kind: "UNREADABLE"; message: string };

/** Shopify gift-card credits are not provider-idempotent. Before replaying a
 * credit ledger key, prove whether the distinctive rollback transaction landed. */
async function findCreditEvidence(
  admin: AdminGraphqlClient,
  shop: string,
  row: TransferRow,
): Promise<CreditEvidence> {
  let history: GiftCardTransactionHistory;
  try {
    history = await listGiftCardTransactions(
      admin,
      shop,
      row.shopifyGiftCardId,
    );
  } catch (error) {
    return { kind: "UNREADABLE", message: safeErrorDetail(error) };
  }
  const note = `Quadru gift card transfer ${row.id} rollback`;
  const ours = history.transactions.find(
    (transaction) =>
      transaction.kind === "CREDIT" &&
      transaction.note === note &&
      transaction.amountMinor === row.amountMinor,
  );
  if (ours) return { kind: "FOUND", transactionId: ours.id };
  if (!history.complete) {
    return {
      kind: "UNREADABLE",
      message: "The card has more transactions than one read returns.",
    };
  }
  return { kind: "ABSENT" };
}

type ActivationEvidenceRead =
  | { kind: "READ"; evidence: SquareGiftCardActivationEvidence | null }
  | { kind: "UNREADABLE"; message: string };

async function readActivationEvidence(
  shop: string,
  squareGiftCardId: string,
  transferId: string,
): Promise<ActivationEvidenceRead> {
  try {
    return {
      kind: "READ",
      evidence: await findGiftCardActivationByReference(
        shop,
        squareGiftCardId,
        transferId,
      ),
    };
  } catch (error) {
    return { kind: "UNREADABLE", message: safeErrorDetail(error) };
  }
}

function activationMatches(
  row: TransferRow,
  evidence: SquareGiftCardActivationEvidence,
): boolean {
  return (
    evidence.amountMinor === row.amountMinor &&
    (evidence.currencyCode === null ||
      evidence.currencyCode === row.currencyCode)
  );
}

/** The Square location that receives the activation: the merchant's inventory
 *  sync location when set, otherwise this shop's first ACTIVE location by name
 *  — the cached location table keeps every status Square reports, and an
 *  INACTIVE location would refuse every activation. null means the shop must
 *  choose one in Settings first. */
async function resolveSquareLocationId(shop: string): Promise<string | null> {
  const settings = await getShopSettings(shop);
  const chosen = settings.squareSyncLocationId?.trim();
  if (chosen) return chosen;
  const first = await prisma.squareLocation.findFirst({
    where: { shop, status: "ACTIVE" },
    orderBy: { name: "asc" },
    select: { squareLocationId: true },
  });
  return first?.squareLocationId ?? null;
}

/** Digits only — a scanner may add spaces, and staff may type them. */
function normalizeGan(gan: string): string {
  return gan.replace(/\s+/g, "");
}

function lastFour(gan: string): string {
  return gan.slice(-4);
}

/** Equality-only keyed digest: prevents two transfers from claiming the same
 * bearer GAN without storing another reversible copy. */
function ganFingerprint(shop: string, gan: string): string {
  const secret = process.env.SHOPIFY_API_SECRET;
  if (!secret) throw new Error("SHOPIFY_API_SECRET is required");
  return crypto
    .createHmac("sha256", secret)
    .update(`${shop}\0${gan}`)
    .digest("hex");
}

function squareBuyerInstrumentId(row: TransferRow): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${row.shop}\0${row.shopifyGiftCardId}`)
    .digest("hex")
    .slice(0, 40);
  return `QUADRU_SHOPIFY_GIFT_CARD_${digest}`;
}

/** The stored GAN, or null when it cannot be decrypted. A transfer without a
 *  readable GAN cannot be resumed or rolled back by this app. */
function readStoredGan(row: TransferRow): string | null {
  if (!row.squareGanEncrypted) return null;
  try {
    return decryptToken(row.squareGanEncrypted);
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------
// Preconditions
// -----------------------------------------------------------------------

interface PreconditionReads {
  card: ShopifyGiftCard;
  gan: string;
  ganFingerprint: string;
  ganLast4: string;
  squareCard: SquareGiftCard | null;
  locationId: string;
}

/**
 * Every read-only check both the confirm step and the execute step apply. It
 * writes nothing.
 *
 * Execute re-runs it because the customer can spend the web card between the
 * two calls: the amount this returns is the CURRENT balance, and execute freezes
 * that value on the row.
 */
async function readPreconditions(
  admin: AdminGraphqlClient,
  shop: string,
  input: { giftCardId: string; gan: string },
): Promise<
  { ok: true; reads: PreconditionReads } | { ok: false; message: string }
> {
  const giftCardId = input.giftCardId.trim();
  if (!giftCardId) return { ok: false, message: MSG.cardMissing };

  const shopifyRead = await readShopifyCard(admin, shop, giftCardId);
  if (shopifyRead.kind === "UNREADABLE") {
    return { ok: false, message: MSG.cardUnreadable };
  }
  const card = shopifyRead.card;
  if (!card) return { ok: false, message: MSG.cardMissing };
  if (!card.enabled) return { ok: false, message: MSG.cardDisabled };
  if (card.balanceMinor <= 0) return { ok: false, message: MSG.cardEmpty };
  if (!SUPPORTED_CURRENCIES.includes(card.currencyCode)) {
    return { ok: false, message: MSG.currencyUnsupported };
  }
  if (card.balanceMinor > MAX_TRANSFER_AMOUNT_MINOR) {
    return { ok: false, message: MSG.amountOverCap };
  }

  const gan = normalizeGan(input.gan);
  if (
    !/^\d+$/.test(gan) ||
    gan.length < MIN_GAN_DIGITS ||
    gan.length > MAX_GAN_DIGITS
  ) {
    return { ok: false, message: MSG.ganFormat };
  }

  // An unregistered GAN (null) is the normal case for new card stock. A card
  // Square already knows is acceptable only while it is still PENDING with a
  // zero balance; ACTIVE means the card is in use and its holder would lose the
  // balance we are about to overwrite.
  const squareRead = await readSquareCard(shop, gan);
  if (squareRead.kind === "UNREADABLE") {
    return { ok: false, message: MSG.ganUnreadable };
  }
  const squareCard = squareRead.card;
  if (squareCard) {
    if (squareCard.state !== "PENDING" || squareCard.balanceMinor !== 0) {
      return { ok: false, message: MSG.ganActive };
    }
    if (
      squareCard.currencyCode !== null &&
      squareCard.currencyCode !== card.currencyCode
    ) {
      return { ok: false, message: MSG.ganCurrency };
    }
  }

  const fingerprint = ganFingerprint(shop, gan);
  // One transfer at a time per source AND destination card. The partial unique
  // indexes repeat this guard atomically at create time to close the read/create
  // race between two requests.
  const running = await prisma.giftCardTransfer.findFirst({
    where: {
      shop,
      status: { in: [...NON_TERMINAL_STATUSES] },
      OR: [
        { shopifyGiftCardId: card.id },
        { squareGanFingerprint: fingerprint },
      ],
    },
    select: { id: true },
  });
  if (running) return { ok: false, message: MSG.transferInFlight };

  const locationId = await resolveSquareLocationId(shop);
  if (!locationId) return { ok: false, message: MSG.noLocation };

  return {
    ok: true,
    reads: {
      card,
      gan,
      ganFingerprint: fingerprint,
      ganLast4: lastFour(gan),
      squareCard,
      locationId,
    },
  };
}

// -----------------------------------------------------------------------
// Steps
// -----------------------------------------------------------------------

/** The debit either advances the row to DEBITED (CONTINUE) or ends the transfer
 *  (STOP) with a state the merchant must see. */
type DebitOutcome =
  { kind: "CONTINUE"; row: TransferRow } | { kind: "STOP"; settled: Settled };

/**
 * Step 1 — zero the Shopify card.
 *
 * A ShopifyGiftCardUserError is a DEFINITIVE rejection: nothing landed, no
 * Square call happens, and the transfer ends FAILED. Any other throw is
 * AMBIGUOUS, so we checkpoint RECONCILING and then read the card back. A zero
 * balance proves the debit landed; the untouched balance proves it did not.
 */
async function runDebitStep(
  admin: AdminGraphqlClient,
  shop: string,
  row: TransferRow,
): Promise<DebitOutcome> {
  const step = await beginStep({
    provider: "SHOPIFY",
    operation: "giftCardDebit",
    step: "debit",
    transferId: row.id,
    shop,
    requestBody: {
      giftCardId: row.shopifyGiftCardId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
    },
  });

  if (step.kind === "TERMINAL") {
    if (!step.landed) {
      // The ledger holds a non-landing terminal for this key: the debit was
      // rejected on an earlier attempt and must not be sent again.
      const failed = await transitionTransfer(row, BEFORE_DEBIT, "FAILED", {
        error: "Shopify rejected the debit.",
        completedAt: new Date(),
        ...terminalPatch(),
      });
      return { kind: "STOP", settled: settled(failed.row, false) };
    }
    const debited = await transitionTransfer(row, BEFORE_DEBIT, "DEBITED", {
      shopifyDebitTransactionId:
        row.shopifyDebitTransactionId ?? recordedStepId(step, "transactionId"),
    });
    if (!debited.fired) return { kind: "STOP", settled: lostRace(debited.row) };
    return { kind: "CONTINUE", row: debited.row };
  }

  try {
    const result = await debitGiftCard(admin, shop, {
      giftCardId: row.shopifyGiftCardId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
      note: `Quadru gift card transfer ${row.id}`,
    });
    await settleLedger(() =>
      markProviderOperationSuccess(step.handle, {
        providerResponseId: result.transactionId,
      }),
    );
    const debited = await transitionTransfer(row, BEFORE_DEBIT, "DEBITED", {
      shopifyDebitTransactionId: result.transactionId,
      error: null,
    });
    if (!debited.fired) return { kind: "STOP", settled: lostRace(debited.row) };
    return { kind: "CONTINUE", row: debited.row };
  } catch (error) {
    const message = safeErrorDetail(error);

    if (error instanceof ShopifyGiftCardUserError) {
      // Definitive: Shopify parsed the request and refused it. No money moved,
      // so no Square call and no rollback.
      await settleLedger(() =>
        markProviderOperationError(step.handle, message),
      );
      const failed = await transitionTransfer(row, BEFORE_DEBIT, "FAILED", {
        error: message,
        completedAt: new Date(),
        ...terminalPatch(),
      });
      return {
        kind: "STOP",
        settled: settled(
          failed.row,
          false,
          "Shopify refused the debit. The card is unchanged.",
        ),
      };
    }

    // Ambiguous: the request may have landed. Checkpoint first, then read the
    // card's TRANSACTION HISTORY, never its bare balance: our debit names this
    // transfer in its note, so the history separates "our debit landed" from
    // "the customer emptied the card online in the same window" — two stories
    // a zero balance tells identically, and only the first may continue to the
    // Square side.
    await markProviderOperationReconciling(step.handle, message);
    const evidence = await findDebitEvidence(admin, shop, row);
    if (evidence.kind === "FOUND") {
      // The debit landed. VERIFIED, not SUCCESS: a read proved it, the provider
      // never answered cleanly.
      await settleLedger(() =>
        finalizeProviderOperationVerified(step.handle, {
          outcome: "DEBIT_VERIFIED_TRANSACTION",
          transactionId: evidence.transactionId,
        }),
      );
      const debited = await transitionTransfer(row, BEFORE_DEBIT, "DEBITED", {
        shopifyDebitTransactionId:
          row.shopifyDebitTransactionId ?? evidence.transactionId,
        error: null,
      });
      if (!debited.fired)
        return { kind: "STOP", settled: lostRace(debited.row) };
      return { kind: "CONTINUE", row: debited.row };
    }

    // Not landed, or the read could not tell. Both stop here.
    //
    // A provably-not-landed debit cannot be terminalized cleanly: from
    // RECONCILING the ledger offers only finalizeProviderOperationVerified (for
    // a landed write), and markProviderOperationError fires from PENDING alone.
    // So the ledger row stays RECONCILING and the transfer goes
    // NEEDS_ATTENTION, where a human decides between Resume (re-drive the debit)
    // and abandoning the transfer. We deliberately do NOT call it FAILED on the
    // strength of one read: a stale or partial answer would tell the merchant
    // "nothing happened" about money that already left the card.
    const detail =
      evidence.kind === "UNREADABLE"
        ? `${message} The card could not be read back: ${evidence.message}`
        : `${message} No debit for this transfer is on the card.`;
    return { kind: "STOP", settled: await needsAttention(row, detail) };
  }
}

/**
 * Steps 2 and 3 — register the physical card if Square does not know the GAN,
 * then ACTIVATE it for the frozen amount with reference_id = transfer id.
 *
 * Only a DEBITED transfer reaches this. A definitive Square rejection rolls the
 * Shopify debit back. An ambiguous activation is resolved by reading the card
 * BEFORE any credit — see the comment on that branch.
 */
async function runSquareSteps(
  admin: AdminGraphqlClient,
  shop: string,
  row: TransferRow,
  gan: string,
  squareCard: SquareGiftCard | null,
  locationId: string,
): Promise<Settled> {
  let squareGiftCardId = squareCard?.id ?? row.squareGiftCardId ?? null;

  if (!squareGiftCardId) {
    const createStep = await beginStep({
      provider: "SQUARE",
      operation: "giftCardsCreate",
      step: "square-create",
      transferId: row.id,
      shop,
      requestBody: { ganLast4: row.squareGanLast4, ganSource: GAN_SOURCE },
    });

    if (createStep.kind === "TERMINAL") {
      if (!createStep.landed) {
        return rollbackDebit(admin, shop, row, "Square refused the card.");
      }
      squareGiftCardId = recordedStepId(createStep, "squareGiftCardId");
      if (!squareGiftCardId) {
        const seen = await readSquareCard(shop, gan);
        if (seen.kind === "UNREADABLE") {
          return needsAttention(row, MSG.ganUnreadable);
        }
        if (!seen.card) {
          return rollbackDebit(
            admin,
            shop,
            row,
            "The Square card is not registered.",
          );
        }
        squareGiftCardId = seen.card.id;
      }
    } else {
      try {
        const created = await createPhysicalGiftCard(shop, {
          gan,
          ganSource: GAN_SOURCE,
          idempotencyKey: createStep.idempotencyKey,
        });
        squareGiftCardId = created.id;
        await settleLedger(() =>
          markProviderOperationSuccess(createStep.handle, {
            providerResponseId: created.id,
          }),
        );
      } catch (error) {
        const message = safeErrorDetail(error);
        if (error instanceof SquareApiError && !isAmbiguousSquareError(error)) {
          // Definitive: Square parsed the request and refused it. Nothing was
          // registered, so nothing can be activated — restore the balance.
          await settleLedger(() =>
            markProviderOperationError(createStep.handle, message),
          );
          return rollbackDebit(admin, shop, row, message);
        }
        await markProviderOperationReconciling(createStep.handle, message);
        const seen = await readSquareCard(shop, gan);
        if (seen.kind === "UNREADABLE") return needsAttention(row, message);
        const registered = seen.card;
        if (registered) {
          await settleLedger(() =>
            finalizeProviderOperationVerified(createStep.handle, {
              outcome: "SQUARE_CARD_REGISTERED",
              squareGiftCardId: registered.id,
            }),
          );
          squareGiftCardId = registered.id;
        } else {
          // Provably not registered, and registration alone moves no money, so
          // the rollback is safe here.
          return rollbackDebit(admin, shop, row, message);
        }
      }
    }
  }

  const activateStep = await beginStep({
    provider: "SQUARE",
    operation: "giftCardActivityActivate",
    step: "square-activate",
    transferId: row.id,
    shop,
    requestBody: {
      ganLast4: row.squareGanLast4,
      locationId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
      referenceId: row.id,
    },
  });

  if (activateStep.kind === "TERMINAL") {
    if (!activateStep.landed) {
      return rollbackDebit(admin, shop, row, "Square refused the activation.");
    }
    return completeTransfer(
      row,
      recorded(activateStep.reconciliationResult, "squareGiftCardId") ??
        squareGiftCardId,
      recordedStepId(activateStep, "squareActivityId") ?? row.squareActivityId,
    );
  }

  try {
    const activation = await activateGiftCard(shop, {
      gan,
      locationId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
      referenceId: row.id,
      buyerPaymentInstrumentId: squareBuyerInstrumentId(row),
      idempotencyKey: activateStep.idempotencyKey,
    });
    await settleLedger(() =>
      markProviderOperationSuccess(activateStep.handle, {
        providerResponseId: activation.activityId,
      }),
    );
    return completeTransfer(
      row,
      activation.giftCardId ?? squareGiftCardId,
      activation.activityId,
    );
  } catch (error) {
    const message = safeErrorDetail(error);

    if (error instanceof SquareApiError && !isAmbiguousSquareError(error)) {
      await settleLedger(() =>
        markProviderOperationError(activateStep.handle, message),
      );
      return rollbackDebit(admin, shop, row, message);
    }

    // AMBIGUOUS activation. This is the one branch where a wrong guess pays the
    // customer twice: the activation may already hold the money, and a credit
    // would put the same amount back on the Shopify card. So NOTHING is credited
    // until a read of the Square card settles it.
    await markProviderOperationReconciling(activateStep.handle, message);
    const seen = await readSquareCard(shop, gan);
    if (seen.kind === "UNREADABLE") {
      // Unknown. Leave the money where it is and let a human look.
      return needsAttention(row, message);
    }
    const card = seen.card;
    if (
      card &&
      card.state === "ACTIVE" &&
      card.balanceMinor === row.amountMinor
    ) {
      const activity = await readActivationEvidence(shop, card.id, row.id);
      if (
        activity.kind === "UNREADABLE" ||
        !activity.evidence ||
        !activationMatches(row, activity.evidence)
      ) {
        return needsAttention(
          row,
          activity.kind === "UNREADABLE"
            ? `${message} The activation history could not be read: ${activity.message}`
            : `${message} No matching Square activation belongs to this transfer.`,
        );
      }
      const evidence = activity.evidence;
      await settleLedger(() =>
        finalizeProviderOperationVerified(activateStep.handle, {
          outcome: "SQUARE_ACTIVATION_VERIFIED",
          squareGiftCardId: evidence.giftCardId,
          squareActivityId: evidence.activityId,
        }),
      );
      return completeTransfer(row, evidence.giftCardId, evidence.activityId);
    }
    // A missing/PENDING read after a timeout is not durable proof that Square
    // did not commit; provider reads can lag the write. Leave both cards alone.
    return needsAttention(row, message);
  }
}

/** Step 4 — put the frozen amount back on the Shopify card. Callers must have
 *  proved the Square side did NOT take the money first. */
async function rollbackDebit(
  admin: AdminGraphqlClient,
  shop: string,
  row: TransferRow,
  reason: string,
): Promise<Settled> {
  const step = await beginStep({
    provider: "SHOPIFY",
    operation: "giftCardCredit",
    step: "credit",
    transferId: row.id,
    shop,
    requestBody: {
      giftCardId: row.shopifyGiftCardId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
    },
  });

  if (step.kind === "TERMINAL") {
    if (step.landed) {
      const done = await transitionTransfer(row, AFTER_DEBIT, "ROLLED_BACK", {
        shopifyCreditTransactionId:
          row.shopifyCreditTransactionId ??
          recordedStepId(step, "transactionId"),
        error: reason,
        completedAt: new Date(),
        ...terminalPatch(),
      });
      // `ok` stays false here: a rollback is a failed TRANSFER. The staff-driven
      // rollback action re-reads the status and reports its own success.
      return settled(done.row, false);
    }
    return needsAttention(row, `${reason} The credit was refused.`);
  }

  if (step.isReplay) {
    const evidence = await findCreditEvidence(admin, shop, row);
    await settleLedger(() =>
      markProviderOperationReconciling(
        step.handle,
        "Reconciling a previous gift-card credit before retry.",
      ),
    );
    if (evidence.kind === "FOUND") {
      await settleLedger(() =>
        finalizeProviderOperationVerified(step.handle, {
          outcome: "CREDIT_VERIFIED_TRANSACTION",
          transactionId: evidence.transactionId,
        }),
      );
      const done = await transitionTransfer(row, AFTER_DEBIT, "ROLLED_BACK", {
        shopifyCreditTransactionId: evidence.transactionId,
        error: reason,
        completedAt: new Date(),
        ...terminalPatch(),
      });
      return settled(done.row, false);
    }
    if (evidence.kind === "UNREADABLE") {
      return needsAttention(
        row,
        `${reason} The earlier credit could not be reconciled: ${evidence.message}`,
        "The Shopify credit outcome is uncertain. Check the card before retrying.",
      );
    }
    // A complete transaction history proves the earlier attempt did not land.
    // Return the ledger to PENDING by beginning it once more under this transfer
    // action claim, then send exactly once below.
    const retry = await beginStep({
      provider: "SHOPIFY",
      operation: "giftCardCredit",
      step: "credit",
      transferId: row.id,
      shop,
      requestBody: {
        giftCardId: row.shopifyGiftCardId,
        amountMinor: row.amountMinor,
        currencyCode: row.currencyCode,
      },
    });
    if (retry.kind !== "SEND") {
      return needsAttention(
        row,
        `${reason} The credit could not be reclaimed.`,
      );
    }
    step.handle = retry.handle;
  }

  try {
    const credit = await creditGiftCard(admin, shop, {
      giftCardId: row.shopifyGiftCardId,
      amountMinor: row.amountMinor,
      currencyCode: row.currencyCode,
      note: `Quadru gift card transfer ${row.id} rollback`,
    });
    await settleLedger(() =>
      markProviderOperationSuccess(step.handle, {
        providerResponseId: credit.transactionId,
      }),
    );
    const done = await transitionTransfer(row, AFTER_DEBIT, "ROLLED_BACK", {
      shopifyCreditTransactionId: credit.transactionId,
      error: reason,
      completedAt: new Date(),
      ...terminalPatch(),
    });
    return settled(done.row, false);
  } catch (error) {
    const message = safeErrorDetail(error);
    if (error instanceof ShopifyGiftCardUserError) {
      await settleLedger(() =>
        markProviderOperationError(step.handle, message),
      );
    } else {
      await markProviderOperationReconciling(step.handle, message);
    }
    // The credit may have landed. Recovery reads the distinctive transaction
    // before any retry, so never ask staff to send another blind credit.
    return needsAttention(
      row,
      `${reason} The Shopify credit outcome is uncertain: ${message}`,
      "The Shopify credit outcome is uncertain. Check the card before retrying.",
    );
  }
}

async function completeTransfer(
  row: TransferRow,
  squareGiftCardId: string | null,
  squareActivityId: string | null,
): Promise<Settled> {
  const done = await transitionTransfer(row, AFTER_DEBIT, "COMPLETED", {
    squareGiftCardId,
    squareActivityId,
    error: null,
    completedAt: new Date(),
    ...terminalPatch(),
  });
  return settled(done.row, done.row.status === "COMPLETED");
}

/** Park a transfer for a human. `detail` is the operator record kept on the row;
 *  `message` is what the merchant reads, and defaults to the plain status line. */
async function needsAttention(
  row: TransferRow,
  detail: string,
  message?: string,
): Promise<Settled> {
  const stuck = await transitionTransfer(
    row,
    ["PENDING", "DEBITED", "NEEDS_ATTENTION"],
    "NEEDS_ATTENTION",
    {
      error: detail,
      operationAction: null,
      operationClaimId: null,
      operationClaimedAt: null,
    },
  );
  return settled(stuck.row, false, message);
}

// -----------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------

/**
 * Find the customer's gift card by the last characters of its code. Shopify
 * exposes no full-code lookup, so this is a substring match on the mask.
 */
export async function searchShopifyGiftCards(
  admin: AdminGraphqlClient,
  shop: string,
  lastCharacters: string,
): Promise<
  { ok: true; cards: ShopifyGiftCard[] } | { ok: false; message: string }
> {
  const query = lastCharacters.trim();
  if (query.length < MIN_SEARCH_CHARACTERS) {
    return { ok: false, message: MSG.searchTooShort };
  }
  try {
    return { ok: true, cards: await findGiftCards(admin, shop, query) };
  } catch {
    return { ok: false, message: MSG.searchFailed };
  }
}

/**
 * Check both cards before the merchant confirms. This writes nothing: it reads
 * the Shopify card, reads the Square card behind the scanned GAN, and mints the
 * clientToken that makes the confirm button safe to press twice.
 */
export async function validateTransferPreconditions(
  admin: AdminGraphqlClient,
  shop: string,
  input: { giftCardId: string; gan: string },
): Promise<
  | { ok: true; card: ShopifyGiftCard; ganLast4: string; clientToken: string }
  | { ok: false; message: string }
> {
  const checked = await readPreconditions(admin, shop, input);
  if (!checked.ok) return { ok: false, message: checked.message };
  return {
    ok: true,
    card: checked.reads.card,
    ganLast4: checked.reads.ganLast4,
    clientToken: crypto.randomUUID(),
  };
}

/**
 * Move the balance. One call: validate, create the audit row, debit Shopify,
 * register and activate the Square card.
 *
 * The validation reads run again here on purpose. The customer can spend the web
 * card between the confirm screen and this call, so the amount frozen on the row
 * is the balance read HERE, never the one the confirm screen showed.
 */
export async function executeGiftCardTransfer(
  admin: AdminGraphqlClient,
  shop: string,
  input: {
    giftCardId: string;
    gan: string;
    clientToken: string;
    initiatedBy?: string | null;
  },
): Promise<TransferResult> {
  const clientToken = input.clientToken?.trim();
  if (!clientToken) return refuse(MSG.noToken);

  // Idempotency lookup comes before mutable card checks. A delayed retry must
  // return the transfer created by the first request even though that request
  // has since emptied Shopify or activated Square.
  const existing = (await prisma.giftCardTransfer.findFirst({
    where: { shop, clientToken },
    select: TRANSFER_SELECT,
  })) as TransferRow | null;
  if (existing) {
    return toResult(settled(existing, existing.status === "COMPLETED"));
  }

  const checked = await readPreconditions(admin, shop, input);
  if (!checked.ok) return refuse(checked.message);
  const {
    card,
    gan,
    ganFingerprint: fingerprint,
    ganLast4,
    squareCard,
    locationId,
  } = checked.reads;
  const operationClaimId = crypto.randomUUID();
  const operationClaimedAt = new Date();

  let row: TransferRow;
  try {
    row = (await prisma.giftCardTransfer.create({
      data: {
        shop,
        direction: "SHOPIFY_TO_SQUARE",
        status: "PENDING",
        clientToken,
        // Frozen here and never recomputed: the debit, the activation, and any
        // credit all use this one amount.
        amountMinor: card.balanceMinor,
        currencyCode: card.currencyCode,
        shopifyGiftCardId: card.id,
        shopifyMaskedCode: card.maskedCode,
        shopifyLastCharacters: card.lastCharacters,
        squareGanEncrypted: encryptToken(gan),
        squareGanFingerprint: fingerprint,
        squareGanLast4: ganLast4,
        operationAction: "EXECUTE",
        operationClaimId,
        operationClaimedAt,
        initiatedBy: input.initiatedBy ?? null,
      },
      select: TRANSFER_SELECT,
    })) as TransferRow;
  } catch (error) {
    // Double submit: the same confirm screen posted twice. @@unique([shop,
    // clientToken]) makes the second create lose, and the merchant sees the
    // first transfer's current state instead of a second debit.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const existing = (await prisma.giftCardTransfer.findFirst({
        where: { shop, clientToken },
        select: TRANSFER_SELECT,
      })) as TransferRow | null;
      if (existing) {
        return toResult(settled(existing, existing.status === "COMPLETED"));
      }
      return refuse(MSG.transferInFlight);
    }
    throw error;
  }

  const debit = await runDebitStep(admin, shop, row);
  if (debit.kind === "STOP") return toResult(debit.settled);

  return toResult(
    await runSquareSteps(admin, shop, debit.row, gan, squareCard, locationId),
  );
}

/**
 * Staff pressed Resume on a stuck transfer. Read provider truth first, then
 * re-drive the same steps: the ledger never re-sends a step that already landed,
 * so this is safe to press repeatedly.
 */
export async function resumeGiftCardTransfer(
  admin: AdminGraphqlClient,
  shop: string,
  transferId: string,
): Promise<TransferResult> {
  let row = await loadTransfer(shop, transferId);
  if (!row) return refuse(MSG.notFound);
  if (!NON_TERMINAL_STATUSES.includes(row.status as GiftCardTransferStatus)) {
    return refuse(`${describeStatus(row)} ${MSG.resumeUnavailable}`, row);
  }

  const gan = readStoredGan(row);
  if (!gan) return refuse(MSG.ganLost, row);

  const locationId = await resolveSquareLocationId(shop);
  if (!locationId) return refuse(MSG.noLocation, row);

  const claim = await claimTransferAction(row, "RESUME");
  if (!claim.claimed) return refuse(MSG.actionInFlight, claim.row);
  row = claim.row;

  const squareRead = await readSquareCard(shop, gan);
  if (squareRead.kind === "UNREADABLE") {
    await releaseTransferClaim(row);
    return refuse(MSG.ganUnreadable, row);
  }
  const squareCard = squareRead.card;

  // State and amount are insufficient ownership proof. reference_id lives on
  // the activity, so only that activity can finish an ambiguous activation.
  if (
    squareCard &&
    squareCard.state === "ACTIVE" &&
    squareCard.balanceMinor === row.amountMinor
  ) {
    const activity = await readActivationEvidence(shop, squareCard.id, row.id);
    if (
      activity.kind === "READ" &&
      activity.evidence &&
      activationMatches(row, activity.evidence)
    ) {
      return toResult(
        await completeTransfer(
          row,
          activity.evidence.giftCardId,
          activity.evidence.activityId,
        ),
      );
    }
    return toResult(
      await needsAttention(
        row,
        activity.kind === "UNREADABLE"
          ? `The Square activation history could not be read: ${activity.message}`
          : "The active Square card has no matching activation for this transfer.",
        MSG.squareCardInUse,
      ),
    );
  }
  if (squareCard && squareCard.state === "ACTIVE") {
    // ACTIVE with some other balance. It may be our activation after a partial
    // redemption, or another shop's card. Either way, activating again or
    // crediting the Shopify card could pay twice. Stop.
    return toResult(
      await needsAttention(
        row,
        `The Square card is ACTIVE holding ${squareCard.balanceMinor}, not the frozen ${row.amountMinor}.`,
        MSG.squareCardInUse,
      ),
    );
  }

  // Where did the debit stop? The Shopify balance answers it: we always debit
  // the whole balance, so zero means the debit landed.
  const shopifyRead = await readShopifyCard(admin, shop, row.shopifyGiftCardId);
  if (shopifyRead.kind === "UNREADABLE") {
    await releaseTransferClaim(row);
    return refuse(MSG.cardUnreadable, row);
  }
  const card = shopifyRead.card;
  if (!card) return toResult(await needsAttention(row, MSG.cardMissing));

  let current = row;
  if (card.balanceMinor === 0) {
    if (current.status !== "DEBITED") {
      // Zero alone is not proof OUR debit landed — the customer emptying the
      // card online reads the same. Only a debit naming this transfer in the
      // card's history moves the row forward.
      const evidence = await findDebitEvidence(admin, shop, current);
      if (evidence.kind === "UNREADABLE") {
        await releaseTransferClaim(current);
        return refuse(MSG.cardUnreadable, current);
      }
      if (evidence.kind === "ABSENT") {
        return toResult(await needsAttention(current, MSG.balanceMoved));
      }
      const debited = await transitionTransfer(
        current,
        BEFORE_DEBIT,
        "DEBITED",
        {
          shopifyDebitTransactionId:
            current.shopifyDebitTransactionId ?? evidence.transactionId,
          error: null,
        },
      );
      if (!debited.fired) return toResult(lostRace(debited.row));
      current = debited.row;
    }
  } else if (
    card.balanceMinor === current.amountMinor &&
    current.status !== "DEBITED"
  ) {
    // The debit did not land. Re-drive it — the ledger decides whether that is a
    // send or a resolved terminal.
    const debit = await runDebitStep(admin, shop, current);
    if (debit.kind === "STOP") return toResult(debit.settled);
    current = debit.row;
  } else {
    // Any other balance is a story we cannot read: a partial spend, or a credit
    // that already restored the card. Stop and let a human decide.
    return toResult(await needsAttention(current, MSG.balanceMoved));
  }

  return toResult(
    await runSquareSteps(admin, shop, current, gan, squareCard, locationId),
  );
}

/**
 * Staff pressed Roll back. The activation state decides everything, so it is
 * read FIRST: a Square card that already holds the money must be completed, not
 * credited, and an unreadable Square card is never credited at all.
 */
export async function rollbackGiftCardTransfer(
  admin: AdminGraphqlClient,
  shop: string,
  transferId: string,
): Promise<TransferResult> {
  let row = await loadTransfer(shop, transferId);
  if (!row) return refuse(MSG.notFound);
  if (row.status !== "DEBITED" && row.status !== "NEEDS_ATTENTION") {
    return refuse(`${describeStatus(row)} ${MSG.rollbackUnavailable}`, row);
  }

  const gan = readStoredGan(row);
  if (!gan) return refuse(MSG.ganLost, row);

  const claim = await claimTransferAction(row, "ROLLBACK");
  if (!claim.claimed) return refuse(MSG.actionInFlight, claim.row);
  row = claim.row;

  const squareRead = await readSquareCard(shop, gan);
  if (squareRead.kind === "UNREADABLE") {
    await releaseTransferClaim(row);
    return refuse(MSG.rollbackAmbiguous, row);
  }
  const squareCard = squareRead.card;
  if (squareCard && squareCard.state === "ACTIVE") {
    // The money is on the physical card. Crediting now would pay twice. A
    // partial balance is refused too: it reads as our activation with some of it
    // already spent at the counter.
    await releaseTransferClaim(row);
    return refuse(
      squareCard.balanceMinor === row.amountMinor
        ? MSG.rollbackAfterActivation
        : MSG.squareCardInUse,
      row,
    );
  }

  // A non-ACTIVE card read is NOT proof the activation never landed. The
  // execute path refuses to credit on exactly this read after an ambiguous
  // ACTIVATE ("provider reads can lag the write"), and a rollback pressed
  // moments later must hold itself to the same standard. The activity list is
  // a second, independent read, and an ACTIVATE naming this transfer means the
  // money is on the card no matter what state the card read reported. The
  // check is skippable only when Square holds no card for this GAN and no
  // earlier step recorded a card id: an ACTIVATE cannot land on a card that
  // was never registered.
  const squareGiftCardId = squareCard?.id ?? row.squareGiftCardId;
  if (squareGiftCardId) {
    const activity = await readActivationEvidence(
      shop,
      squareGiftCardId,
      row.id,
    );
    if (activity.kind === "UNREADABLE") {
      await releaseTransferClaim(row);
      return refuse(MSG.rollbackAmbiguous, row);
    }
    if (activity.evidence) {
      await releaseTransferClaim(row);
      return refuse(
        activationMatches(row, activity.evidence)
          ? MSG.rollbackAfterActivation
          : MSG.squareCardInUse,
        row,
      );
    }
  }

  // Prove the debit landed before crediting. A NEEDS_ATTENTION row can come from
  // an AMBIGUOUS debit that never took anything, and crediting that card would
  // invent money the customer never had. The proof is the card's transaction
  // history — our debit names this transfer in its note. A zero balance alone
  // proves nothing: the customer spending the card online reads the same.
  if (!row.shopifyDebitTransactionId) {
    const evidence = await findDebitEvidence(admin, shop, row);
    if (evidence.kind === "UNREADABLE") {
      await releaseTransferClaim(row);
      return refuse(MSG.cardUnreadable, row);
    }
    if (evidence.kind === "ABSENT") {
      const failed = await transitionTransfer(
        row,
        ["NEEDS_ATTENTION"],
        "FAILED",
        {
          error: "No debit for this transfer is present on the Shopify card.",
          completedAt: new Date(),
          ...terminalPatch(),
        },
      );
      return refuse(MSG.nothingDebited, failed.row);
    }
  }

  // Only here does a ROLLED_BACK row mean the merchant got what they asked for.
  const outcome = await rollbackDebit(
    admin,
    shop,
    row,
    "Rolled back by staff.",
  );
  const rolledBack = outcome.row.status === "ROLLED_BACK";
  return {
    ok: rolledBack,
    message: rolledBack
      ? "Roll back complete. The Shopify balance is restored."
      : outcome.message,
    transfer: toView(outcome.row),
  };
}

/** The transfer history the page shows, newest first. */
export async function listRecentTransfers(
  shop: string,
  limit = 20,
): Promise<GiftCardTransferView[]> {
  const rows = (await prisma.giftCardTransfer.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: TRANSFER_SELECT,
  })) as TransferRow[];
  return rows.map(toView);
}

/** Transfers that need a human: everything marked NEEDS_ATTENTION, plus a
 *  transfer still running after 15 minutes. Recovery at the counter is a staff
 *  decision (the customer is there or gone), so these surface in a banner
 *  instead of going to a background worker. */
export async function listAttentionTransfers(
  shop: string,
): Promise<GiftCardTransferView[]> {
  const staleBefore = new Date(Date.now() - ATTENTION_AGE_MS);
  const rows = (await prisma.giftCardTransfer.findMany({
    where: {
      shop,
      OR: [
        { status: "NEEDS_ATTENTION" },
        {
          status: { in: ["PENDING", "DEBITED"] },
          createdAt: { lt: staleBefore },
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    select: TRANSFER_SELECT,
  })) as TransferRow[];
  return rows.map(toView);
}
