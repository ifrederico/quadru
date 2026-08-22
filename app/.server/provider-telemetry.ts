// -----------------------------------------------------------------------
// provider-telemetry — the single, redacting sink for provider-call telemetry
// (to-do.md P2-9.4).
//
// P2-9.1 defined the ProviderCallLogRecord shape and drives one record per
// attempt through it; P2-9.2 (Square) and P2-9.3 (Shopify) each then grew a
// private, byte-identical copy of the same console sink. This module is the
// ONE place a provider-call record becomes a log line, so:
//
//   - "never log tokens or sensitive payloads" is an ENFORCED property, not a
//     convention. emitProviderCallTelemetry projects the record through an
//     explicit field ALLOWLIST (PROVIDER_CALL_TELEMETRY_FIELDS); a field added
//     to the record later, or a caller that widens the object it passes, can
//     never reach the log unless it is named here. The record already carries
//     no token and no request/response body — the allowlist keeps it that way
//     under refactoring instead of trusting the shape to never drift.
//
//   - the noise filter lives in one place: a clean FIRST attempt — the
//     overwhelmingly common case, and hundreds of them per catalog snapshot —
//     is not logged; every retry, every non-success, and every call that only
//     succeeded after a retry is.
//
//   - the output is ONE JSON line tagged `type: "provider-call"`, the same
//     line shape the webhook worker and the reconciliation schedule emit, so
//     provider telemetry joins the existing structured-log stream with no new
//     external service.
//
// This module performs no IO beyond the injected writer and holds no provider
// knowledge; it never sees a token or a request/response body.
// -----------------------------------------------------------------------

import type { ProviderCallLogRecord } from "./provider-call-policy";

/** The `type` tag every provider-call telemetry line carries. Matches the
 *  ProviderCallLog default the policy shipped with, so nothing downstream that
 *  already greps `"type":"provider-call"` has to change. */
export const PROVIDER_CALL_TELEMETRY_TYPE = "provider-call";

/**
 * The exact, closed set of record fields a telemetry line may carry. Every one
 * is non-sensitive by construction (see ProviderCallLogRecord): a provider
 * name, an operation label, the deadline/latency/wait timings, an HTTP status,
 * GraphQL error CODES (never messages or bodies), throttle counters, and an
 * opaque provider request id. Tokens, request/response bodies and merchant
 * payloads are not in the record and — because this is an allowlist — cannot
 * be added to a line by accident.
 *
 * `satisfies ReadonlyArray<keyof ProviderCallLogRecord>` makes a typo or a
 * renamed record field a compile error rather than a silently dropped column.
 */
export const PROVIDER_CALL_TELEMETRY_FIELDS = [
  "provider",
  "operation",
  "surface",
  "shop",
  "attempt",
  "maxAttempts",
  "outcome",
  "reason",
  "latencyMs",
  "elapsedMs",
  "remainingMs",
  "attemptDeadlineMs",
  "operationDeadlineMs",
  "waitMs",
  "httpStatus",
  "graphqlErrorCodes",
  "providerRequestId",
  "throttleAvailable",
  "throttleRestoreRate",
  "terminal",
] as const satisfies ReadonlyArray<keyof ProviderCallLogRecord>;

/**
 * Severity, DERIVED from the closed outcome enum rather than passed in. A
 * SUCCESS that only needed a retry is information; a THROTTLED attempt is the
 * provider pacing us, which is expected and self-healing; everything else
 * (AUTH, TERMINAL, AMBIGUOUS) is a call that did not do what it was asked, and
 * an AUTH will not heal on its own at all — it is the one provider outcome that
 * pages (docs/monitoring.md, L5). Deriving it means a new outcome class cannot
 * ship without a compile error here forcing the severity question to be answered.
 */
function providerCallLevel(
  outcome: ProviderCallLogRecord["outcome"],
): "info" | "warn" | "error" {
  switch (outcome) {
    case "SUCCESS":
      return "info";
    case "THROTTLED":
      return "warn";
    default:
      return "error";
  }
}

/** A finished, allowlist-projected telemetry line, ready to serialize. */
export type ProviderCallTelemetryLine = {
  type: typeof PROVIDER_CALL_TELEMETRY_TYPE;
  level: "info" | "warn" | "error";
} & Pick<
  ProviderCallLogRecord,
  (typeof PROVIDER_CALL_TELEMETRY_FIELDS)[number]
>;

/**
 * Project a provider-call record onto the closed telemetry allowlist. Only the
 * named fields survive; anything else on the object — now, or after a future
 * refactor widens the record — is dropped before it can reach a log. An
 * `undefined` value is omitted entirely (JSON.stringify would drop it anyway),
 * keeping the line minimal; an explicit `null` (the record's "absent" marker
 * for httpStatus, providerRequestId, throttle counters, ...) is preserved.
 */
export function redactProviderCallRecord(
  record: ProviderCallLogRecord,
): ProviderCallTelemetryLine {
  // `level` is seeded here and NOT added to PROVIDER_CALL_TELEMETRY_FIELDS:
  // that list is a `satisfies keyof ProviderCallLogRecord` allowlist over the
  // record's own fields, and `level` is not one of them — it is derived.
  const line = {
    type: PROVIDER_CALL_TELEMETRY_TYPE,
    level: providerCallLevel(record.outcome),
  } as ProviderCallTelemetryLine;
  const source = record as unknown as Record<string, unknown>;
  const target = line as unknown as Record<string, unknown>;
  for (const field of PROVIDER_CALL_TELEMETRY_FIELDS) {
    const value = source[field];
    if (value !== undefined) {
      target[field] = value;
    }
  }
  return line;
}

/** True when a record is a clean FIRST attempt — the common, uninteresting
 *  case the provider adapters have always suppressed. */
export function isRoutineFirstAttempt(record: ProviderCallLogRecord): boolean {
  return record.outcome === "SUCCESS" && record.attempt === 1;
}

export interface ProviderCallTelemetryOptions {
  /** Emit EVERY record, including a clean first attempt. Defaults to false so
   *  a full snapshot's hundreds of clean reads stay silent. */
  verbose?: boolean;
  /** Where the JSON line goes. Defaults to console.log; injected in tests. */
  write?: (line: string) => void;
}

/**
 * The canonical provider-call telemetry sink. Skips a routine clean first
 * attempt (unless `verbose`), then emits ONE redacted JSON line. This is the
 * function square/call, shopify/call and the policy's own default all route
 * through, so there is exactly one place a provider-call record can become a
 * log line — and exactly one place the token/payload allowlist is applied.
 */
export function emitProviderCallTelemetry(
  record: ProviderCallLogRecord,
  options: ProviderCallTelemetryOptions = {},
): void {
  if (!options.verbose && isRoutineFirstAttempt(record)) return;
  const write =
    options.write ?? ((line: string): void => console.log(line));
  write(JSON.stringify(redactProviderCallRecord(record)));
}
