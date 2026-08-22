// -----------------------------------------------------------------------
// Explicit, CODE-ONLY classification of Shopify inventory-mutation userErrors
// (to-do.md P1-1.3, checkpoint B1).
//
// Pure and side-effect-free: no ledger, no IO, and — critically — the error
// MESSAGE text NEVER influences classification (that substring approach is the
// bug P1-1.3 removes; see isShopifyIdempotentReplay). The exact 2026-07
// documented code sets are hard-coded per operation, so an undocumented, null,
// or empty code fails CLOSED as INCONSISTENT rather than being read as a benign
// or replay-success signal.
//
// This module is NOT yet wired into any caller. Checkpoint B2 will replace
// isShopifyIdempotentReplay and the set/adjust finalize/runner with it
// atomically. Tracked (no @idempotent key) and Square are untouched.
//
// Official enum docs (Admin GraphQL 2026-07):
//   InventorySetQuantitiesUserErrorCode:
//     https://shopify.dev/docs/api/admin-graphql/2026-07/enums/InventorySetQuantitiesUserErrorCode
//   InventoryAdjustQuantitiesUserErrorCode:
//     https://shopify.dev/docs/api/admin-graphql/2026-07/enums/InventoryAdjustQuantitiesUserErrorCode
// -----------------------------------------------------------------------

export type ShopifyInventoryOperation =
  | "inventorySetQuantities"
  | "inventoryAdjustQuantities";

/**
 * The class the P1-1.3 runner/finalizer acts on. Ordered by the approved
 * precedence (highest first): INCONSISTENT > VERIFY > DEFINITIVE > CAS_STALE >
 * CONCURRENT; SUCCESS only for an empty set.
 */
export type ShopifyUserErrorClass =
  | "SUCCESS" // no userErrors
  | "INCONSISTENT" // KEY_PARAMETER_MISMATCH, or a null/empty/undocumented code
  | "VERIFY" // PREVIOUS_ATTEMPT_FAILED — verify landing before any successor
  | "DEFINITIVE" // any other documented code — nothing landed
  | "CAS_STALE" // CHANGE_FROM_QUANTITY_STALE — caller's CAS split
  | "CONCURRENT"; // the WHOLE nonempty set is IDEMPOTENCY_CONCURRENT_REQUEST

// The idempotency + CAS codes (identical strings across both enums).
const KEY_PARAMETER_MISMATCH = "IDEMPOTENCY_KEY_PARAMETER_MISMATCH";
const PREVIOUS_ATTEMPT_FAILED = "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED";
const CONCURRENT_REQUEST = "IDEMPOTENCY_CONCURRENT_REQUEST";
const CHANGE_FROM_QUANTITY_STALE = "CHANGE_FROM_QUANTITY_STALE";

/** Exact 2026-07 InventorySetQuantitiesUserErrorCode values (17). */
export const INVENTORY_SET_QUANTITIES_USER_ERROR_CODES: ReadonlySet<string> =
  new Set([
    "CHANGE_FROM_QUANTITY_STALE",
    "COMPARE_QUANTITY_REQUIRED",
    "COMPARE_QUANTITY_STALE",
    "IDEMPOTENCY_CONCURRENT_REQUEST",
    "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
    "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED",
    "INVALID_INVENTORY_ITEM",
    "INVALID_LOCATION",
    "INVALID_NAME",
    "INVALID_QUANTITY_NEGATIVE",
    "INVALID_QUANTITY_TOO_HIGH",
    "INVALID_QUANTITY_TOO_LOW",
    "INVALID_REASON",
    "INVALID_REFERENCE_DOCUMENT",
    "ITEM_NOT_STOCKED_AT_LOCATION",
    "NO_DUPLICATE_INVENTORY_ITEM_ID_GROUP_ID_PAIR",
    "NON_MUTABLE_INVENTORY_ITEM",
  ]);

/** Exact 2026-07 InventoryAdjustQuantitiesUserErrorCode values (20). */
export const INVENTORY_ADJUST_QUANTITIES_USER_ERROR_CODES: ReadonlySet<string> =
  new Set([
    "ADJUST_QUANTITIES_FAILED",
    "CHANGE_FROM_QUANTITY_STALE",
    "IDEMPOTENCY_CONCURRENT_REQUEST",
    "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
    "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED",
    "INTERNAL_LEDGER_DOCUMENT",
    "INVALID_AVAILABLE_DOCUMENT",
    "INVALID_INVENTORY_ITEM",
    "INVALID_LEDGER_DOCUMENT",
    "INVALID_LOCATION",
    "INVALID_QUANTITY_DOCUMENT",
    "INVALID_QUANTITY_NAME",
    "INVALID_QUANTITY_TOO_HIGH",
    "INVALID_QUANTITY_TOO_LOW",
    "INVALID_REASON",
    "INVALID_REFERENCE_DOCUMENT",
    "ITEM_NOT_STOCKED_AT_LOCATION",
    "MAX_ONE_LEDGER_DOCUMENT",
    "NON_MUTABLE_INVENTORY_ITEM",
    "SERVICE_UNAVAILABLE",
  ]);

function documentedCodes(
  operation: ShopifyInventoryOperation,
): ReadonlySet<string> {
  return operation === "inventorySetQuantities"
    ? INVENTORY_SET_QUANTITIES_USER_ERROR_CODES
    : INVENTORY_ADJUST_QUANTITIES_USER_ERROR_CODES;
}

/** A userError as returned by the mutation payload. Only `code` is consulted —
 *  `message` is intentionally not part of this shape. */
export interface ShopifyUserErrorLike {
  code?: string | null;
}

/**
 * Classify a mutation's userError set by CODE only (P1-1.3). Operation-aware:
 * a code outside the given operation's documented enum is treated as unknown →
 * INCONSISTENT (fail closed). Precedence (first match wins):
 *   1. INCONSISTENT — any KEY_PARAMETER_MISMATCH, or any null/empty/undocumented code
 *   2. VERIFY       — any PREVIOUS_ATTEMPT_FAILED
 *   3. DEFINITIVE   — any other documented code (nothing landed)
 *   4. CAS_STALE    — CHANGE_FROM_QUANTITY_STALE
 *   5. CONCURRENT   — the WHOLE nonempty set is IDEMPOTENCY_CONCURRENT_REQUEST
 *   6. SUCCESS      — no userErrors
 * Message text is never read. A mixed set follows the precedence exactly.
 */
export function classifyShopifyInventoryUserErrors(
  operation: ShopifyInventoryOperation,
  userErrors: ReadonlyArray<ShopifyUserErrorLike>,
): ShopifyUserErrorClass {
  if (userErrors.length === 0) return "SUCCESS";

  const documented = documentedCodes(operation);
  const codes = userErrors.map((error) => error.code);

  // 1. INCONSISTENT — a parameter mismatch, or ANY null/empty/undocumented code.
  //    An unknown code must never be read as benign or as a replay success.
  if (
    codes.some(
      (code) =>
        code === KEY_PARAMETER_MISMATCH ||
        code == null ||
        code === "" ||
        !documented.has(code),
    )
  ) {
    return "INCONSISTENT";
  }

  // 2. VERIFY — a previous attempt under this key failed; verify landing.
  if (codes.some((code) => code === PREVIOUS_ATTEMPT_FAILED)) return "VERIFY";

  // 3. DEFINITIVE — any documented code that is not one of the special four.
  //    After steps 1–2 every code is documented and neither mismatch nor
  //    previous-failed, so the only non-definitive codes left are CAS_STALE and
  //    CONCURRENT; anything else is a definitive rejection (nothing landed).
  if (
    codes.some(
      (code) =>
        code !== CHANGE_FROM_QUANTITY_STALE && code !== CONCURRENT_REQUEST,
    )
  ) {
    return "DEFINITIVE";
  }

  // 4. CAS_STALE — dominates a concurrent tail (definitive > CAS_STALE >
  //    concurrent per the approved precedence).
  if (codes.some((code) => code === CHANGE_FROM_QUANTITY_STALE)) {
    return "CAS_STALE";
  }

  // 5. CONCURRENT — only when the WHOLE (nonempty) set is concurrent.
  if (codes.every((code) => code === CONCURRENT_REQUEST)) return "CONCURRENT";

  // Unreachable given the exhaustive categorization above; fail closed.
  return "INCONSISTENT";
}
