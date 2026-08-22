// Pure classification of app.square.tsx's action result for intent
// "import-item", kept dependency-free (no React, no DOM) so the bulk import
// queue's branching logic is unit-testable without a fetcher or a route.

export type BulkImportStatus = "imported" | "blocked" | "failed" | "abort";

// A real discriminated union (not an optional `reason?`) so callers that
// narrow on `status` get a `reason` guaranteed for "blocked"/"failed" and
// TypeScript can exclude "abort" once a caller has handled and returned on
// it, instead of it lingering in the type of whatever's left.
export type BulkImportClassification =
  | { status: "imported" }
  | { status: "blocked"; reason: string }
  | { status: "failed"; reason: string }
  | { status: "abort" };

const GENERIC_FAILURE_REASON = "Could not import this item. Try again.";

// Anything that doesn't match one of the action's known shapes is treated as
// a failure rather than left unclassified: a bulk run must always be able to
// advance past a queued item, even one the action answered in a shape this
// module doesn't recognize.
export function classifyImportResult(data: unknown): BulkImportClassification {
  if (!data || typeof data !== "object") {
    return { status: "failed", reason: GENERIC_FAILURE_REASON };
  }

  const result = data as Record<string, unknown>;

  if (result.imported === true) {
    return { status: "imported" };
  }
  if (result.shopifyWritePermissionRequired === true) {
    return { status: "abort" };
  }
  if (typeof result.importError === "string") {
    // Only blocker text (importBlocked, the action's 422 branch) counts as
    // "skipped": the item is not ready to import. Every other importError is
    // a failed ATTEMPT (server error, item vanished) and must be reported as
    // such, or the summary tells the merchant a retryable failure was an
    // ineligible item.
    return result.importBlocked === true
      ? { status: "blocked", reason: result.importError }
      : { status: "failed", reason: result.importError };
  }

  return { status: "failed", reason: GENERIC_FAILURE_REASON };
}
