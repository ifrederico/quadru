export type BulkSaveErrorCode =
  | "changed"
  | "validation"
  | "permission"
  | "not-found"
  | "api"
  | "unknown";

export type BulkSaveOutcome =
  | { saved: true; newVersion: string; refreshWarning: string | null }
  | { saved: false; error: string; code: BulkSaveErrorCode };

const ERROR_CODES = new Set<BulkSaveErrorCode>([
  "changed",
  "validation",
  "permission",
  "not-found",
  "api",
  "unknown",
]);

const UNKNOWN_FAILURE: BulkSaveOutcome = {
  saved: false,
  error: "Could not save this item to Square. Try again.",
  code: "unknown",
};

/** Validates fetcher data before the editor trusts its discriminated union. */
export function classifyBulkSaveResult(data: unknown): BulkSaveOutcome {
  if (!data || typeof data !== "object") return UNKNOWN_FAILURE;

  const result = data as Record<string, unknown>;
  if (
    result.saved === true &&
    typeof result.newVersion === "string" &&
    (result.refreshWarning === null ||
      typeof result.refreshWarning === "string")
  ) {
    return {
      saved: true,
      newVersion: result.newVersion,
      refreshWarning: result.refreshWarning,
    };
  }
  if (
    result.saved === false &&
    typeof result.error === "string" &&
    typeof result.code === "string" &&
    ERROR_CODES.has(result.code as BulkSaveErrorCode)
  ) {
    return {
      saved: false,
      error: result.error,
      code: result.code as BulkSaveErrorCode,
    };
  }
  return UNKNOWN_FAILURE;
}
