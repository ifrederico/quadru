// -----------------------------------------------------------------------
// Standalone Shopify Admin adapter for the ledger-backed @idempotent inventory
// state machine (to-do.md P1-1.3, checkpoint B2b-1).
//
// This module is the concrete bridge between runIdempotentInventoryMutation's
// injected ports (send / verify / replaceBodyKey) and the real Shopify Admin
// GraphQL client. It is DELIBERATELY standalone and has ZERO production callers:
// a later B2b step wires it into inventory-sync.ts. Nothing here imports the
// write-bearing sync engine — the mutation and read documents are defined
// locally (mirroring inventory-audit-adapters.ts's precedent) so this module
// carries no transitive dependency on inventory-sync.ts. It does not touch the
// ledger, Prisma, isShopifyIdempotentReplay, Square, tracked-inventory, or
// either extension.
//
// Fail-closed contract (the whole point of P1-1.3). Nothing here EVER throws out
// of send/verify; every unexpected shape resolves to a durable, conservative
// outcome:
//  - send: FIRST parses+validates the STORED {key,input} body and checks its key
//    equals the supplied key. A corrupt/mismatched body or key mismatch is a
//    LOCAL inconsistency detected BEFORE any provider IO — nothing was sent and a
//    resend cannot help — so it returns LOCAL_INCONSISTENT (the runner marks the
//    row INCONSISTENT with zero retry/watermark/provider IO), NEVER AMBIGUOUS.
//    Only a VALID body reaches the provider. From there every response layer is
//    structurally validated (the transport Response object, the parsed JSON body,
//    top-level `errors`, `data`, the operation payload, `userErrors`, and each
//    userError); a cleanly-shaped payload becomes USER_ERRORS (its userErrors
//    passed through VERBATIM for the runner's code-only classifier). EVERYTHING
//    else — a thrown transport, a malformed Response object, unparseable/null/
//    string/array JSON, a malformed `errors` array, any non-2xx, a top-level
//    GraphQL error, or a missing/malformed payload/userErrors — is AMBIGUOUS. The
//    adapter never fabricates a DEFINITIVE "nothing landed" it cannot prove; an
//    ambiguous send routes the runner to a durable RECONCILING checkpoint.
//  - verify: reads the ordered VerificationItem[] with DETERMINISTIC aliased
//    queries in bounded chunks (never one request per item). Each alias binds its
//    own item+location variables, so duplicate items at different locations read
//    independently. Results map back by alias/input index. It fails CLOSED but
//    distinguishes ABSENCE from CORRUPTION. `data` must be a record and EVERY
//    expected alias must be PRESENT. An observed null (→ actual null) is any shape
//    Shopify legitimately returns for "no available quantity here": an explicitly
//    null alias node, an item whose own inventoryLevel is null, a level with an
//    empty quantities array or no "available" entry, or an "available" entry with
//    an explicit null quantity. CORRUPTION fails the WHOLE read as READ_FAILED (a
//    missing alias, a missing required response property, a non-record node/level,
//    a malformed or duplicate "available" entry, or an available quantity that is
//    not a finite integer) — never a fabricated null from a garbled node, never a
//    partial read.
//  - replaceBodyKey: re-serializes the stored body with ONLY the idempotency key
//    replaced (the previous key is burned after PREVIOUS_ATTEMPT_FAILED). It
//    rejects an empty/non-string new key, invalid JSON, a body that is not exactly
//    {key,input}, or an input shape that does not match this adapter's operation —
//    a corrupt successor body is never minted. The parsed `input` is preserved
//    SEMANTICALLY (only `key` changes); because the successor is re-serialized from
//    the validated object, its exact bytes may differ from the stored body (JSON
//    can normalize key order, whitespace, and number/escape formatting) even though
//    the input's meaning is unchanged.
//
// Admin GraphQL 2026-07. The two mutations mirror the already-validated
// inventory-sync.ts documents; the multi-alias read fans an inventoryItem ->
// inventoryLevel -> quantities(names:["available"]) read out per alias. All three
// were re-searched (search_docs.mjs) and validated (validate.mjs) with the
// shopify-admin skill for this checkpoint. Per the 2026-07 schema, BOTH
// InventoryQuantityInput (set) and InventoryChangeInput (adjust) carry a mandatory
// `changeFromQuantity` (Int, or null to skip the CAS check) — that field must be
// PRESENT in every stored entry, which this adapter's body validation enforces.
// -----------------------------------------------------------------------

import { chunk } from "../../lib/chunk";
import type { VerificationItem } from "../provider-operation-ledger";
import type { AdminGraphqlClient } from "../shopify-products";
import {
  runShopifyGraphql,
  shopifyCallFailureMessage,
  type ShopifyCallThrottleOptions,
} from "./call";
import type {
  InventorySendResult,
  VerificationReadResult,
} from "./idempotent-inventory-runner";
import type { ShopifyInventoryOperation } from "./inventory-idempotency";

/**
 * Thrown by the body parser/validator when a stored request body is not a valid
 * {key,input} document for this adapter's operation. send() CATCHES it and returns
 * LOCAL_INCONSISTENT (pre-IO, nothing sent); replaceBodyKey() lets it PROPAGATE so
 * a corrupt successor body is never minted.
 */
export class ShopifyInventoryAdapterBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyInventoryAdapterBodyError";
  }
}

// The two validated @idempotent mutation documents (Admin GraphQL 2026-07),
// mirroring inventory-sync.ts verbatim so the adapter sends byte-identical
// operations while staying standalone. As of 2026-04 the @idempotent key is
// REQUIRED on both mutations.
const INVENTORY_SET_QUANTITIES_MUTATION = `#graphql
  mutation QuadruInventorySetQuantities(
    $input: InventorySetQuantitiesInput!
    $key: String!
  ) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      inventoryAdjustmentGroup {
        changes {
          name
          delta
        }
      }
      userErrors {
        code
        field
        message
      }
    }
  }
`;

const INVENTORY_ADJUST_QUANTITIES_MUTATION = `#graphql
  mutation QuadruInventoryAdjustQuantities(
    $input: InventoryAdjustQuantitiesInput!
    $key: String!
  ) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
      inventoryAdjustmentGroup {
        changes {
          name
          delta
        }
      }
      userErrors {
        code
        field
        message
      }
    }
  }
`;

const MUTATION_BY_OPERATION: Record<ShopifyInventoryOperation, string> = {
  inventorySetQuantities: INVENTORY_SET_QUANTITIES_MUTATION,
  inventoryAdjustQuantities: INVENTORY_ADJUST_QUANTITIES_MUTATION,
};

// Default per-request alias fan-out for verification reads. Bounded so a large
// verification set is split across several deterministic requests instead of one
// unbounded document; overridable so tests can exercise chunk boundaries.
const DEFAULT_VERIFY_CHUNK_SIZE = 50;

/** The strict, exact-key shape of one operation's stored body and entries. */
interface OperationShape {
  /** The operation-specific entry array field. */
  arrayKey: "quantities" | "changes";
  /** The absolute (set) vs incremental (adjust) numeric field on each entry. */
  amountKey: "quantity" | "delta";
  /** The EXACT allowed keys of `input` (nothing more, nothing less). */
  inputKeys: readonly string[];
  /** The EXACT allowed keys of each entry (nothing more, nothing less). */
  entryKeys: readonly string[];
}

const SHAPE_BY_OPERATION: Record<ShopifyInventoryOperation, OperationShape> = {
  inventorySetQuantities: {
    arrayKey: "quantities",
    amountKey: "quantity",
    inputKeys: ["name", "reason", "quantities"],
    entryKeys: ["inventoryItemId", "locationId", "quantity", "changeFromQuantity"],
  },
  inventoryAdjustQuantities: {
    arrayKey: "changes",
    amountKey: "delta",
    inputKeys: ["name", "reason", "changes"],
    entryKeys: ["inventoryItemId", "locationId", "delta", "changeFromQuantity"],
  },
};

interface InventoryMutationUserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

interface ParsedInventoryBody {
  key: string;
  input: Record<string, unknown>;
  /** The whole parsed object (exactly {key,input}), so replaceBodyKey can change
   *  only `key` while preserving the parsed `input` (semantically; re-serializing
   *  the successor may normalize the byte representation). */
  raw: Record<string, unknown>;
}

/**
 * The ports the idempotent runner injects, bound to one AdminGraphqlClient and
 * one validated operation.
 */
export interface ShopifyInventoryAdapter {
  send(idempotencyKey: string, requestBody: string): Promise<InventorySendResult>;
  verify(items: VerificationItem[]): Promise<VerificationReadResult>;
  replaceBodyKey(storedBody: string, newKey: string): string;
}

/**
 * Knobs threaded into the shared Shopify throttle policy (to-do.md P2-9.3). All
 * optional; production callers set only `shop`/`surface` and rely on the WORKER
 * defaults, while tests inject `budget`/`sleep`/`now`/`random`/`log` to make the
 * THROTTLED retry loop deterministic without real backoff waits.
 */
export type ShopifyInventoryThrottleOptions = ShopifyCallThrottleOptions;

export interface ShopifyInventoryAdapterOptions {
  /** Max aliases per verification request (bounded chunking). Must be a finite
   *  integer >= 1; defaults to 50. An invalid value throws at construction. */
  verifyChunkSize?: number;
  /** Shared throttle-policy knobs for the send/verify GraphQL calls. */
  throttle?: ShopifyInventoryThrottleOptions;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** A finite integer (rejects NaN, ±Infinity, fractionals, and non-numbers). */
function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** A finite integer OR an explicit null (the changeFromQuantity CAS field). */
function isIntegerOrNull(value: unknown): value is number | null {
  return value === null || isFiniteInteger(value);
}

/** True iff `key` is an OWN property of `obj` (present, even when its value is
 *  null) — the distinction that separates an explicit null from a missing field. */
function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** True iff `obj` has EXACTLY `expected` as its own keys — nothing more, nothing
 *  less. This is where unexpected/missing fields are rejected. */
function hasExactKeys(
  obj: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(obj);
  return (
    keys.length === expected.length &&
    expected.every((key) => hasOwn(obj, key))
  );
}

/** Structurally validate the resolved transport value is a usable Response. */
/** Describe why the shared throttle policy stopped, without ever leaking a
 *  payload. Shared with every other throttled Shopify call site (call.ts). */
const throttleFailureMessage = shopifyCallFailureMessage;

/** A top-level GraphQL `errors` value must be an array of `{ message? }` records. */
function isGraphqlErrorArray(
  value: unknown,
): value is Array<{ message?: string | null }> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        (entry.message === undefined ||
          entry.message === null ||
          typeof entry.message === "string"),
    )
  );
}

/** A userError must be a record whose code/field/message match the payload shape. */
function isValidUserError(value: unknown): value is InventoryMutationUserError {
  if (!isRecord(value)) return false;
  const { code, field, message } = value;
  if (!(code === undefined || code === null || typeof code === "string")) {
    return false;
  }
  if (
    !(
      field === undefined ||
      field === null ||
      (Array.isArray(field) && field.every((part) => typeof part === "string"))
    )
  ) {
    return false;
  }
  return message === undefined || message === null || typeof message === "string";
}

function describeGraphqlErrors(
  errors: Array<{ message?: string | null }>,
): string {
  return (
    errors
      .map((error) => error.message)
      .filter((message): message is string => Boolean(message))
      .join("; ") || "Shopify GraphQL error"
  );
}

function ambiguous(reason: string): InventorySendResult {
  return { kind: "AMBIGUOUS", reason };
}

function localInconsistent(reason: string): InventorySendResult {
  return { kind: "LOCAL_INCONSISTENT", reason };
}

function readFailed(reason: string): VerificationReadResult {
  return { kind: "READ_FAILED", reason };
}

/** Deterministic GraphQL alias for the i-th item within a verification chunk. */
function aliasFor(index: number): string {
  return `item${index}`;
}

/** Validate one stored entry against its operation's exact shape. */
function validateEntry(
  operation: ShopifyInventoryOperation,
  shape: OperationShape,
  entry: unknown,
  index: number,
): void {
  const where = `${operation} input.${shape.arrayKey}[${index}]`;
  if (!isRecord(entry)) {
    throw new ShopifyInventoryAdapterBodyError(`${where} must be an object`);
  }
  if (!hasExactKeys(entry, shape.entryKeys)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${where} must have exactly {${shape.entryKeys.join(", ")}}`,
    );
  }
  if (!isNonEmptyString(entry.inventoryItemId)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${where}.inventoryItemId must be a non-empty string`,
    );
  }
  if (!isNonEmptyString(entry.locationId)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${where}.locationId must be a non-empty string`,
    );
  }
  if (!isFiniteInteger(entry[shape.amountKey])) {
    throw new ShopifyInventoryAdapterBodyError(
      `${where}.${shape.amountKey} must be a finite integer`,
    );
  }
  // changeFromQuantity is mandatory on both InventoryQuantityInput (set) and
  // InventoryChangeInput (adjust): the key must be PRESENT (guaranteed by the
  // exact-key check above) and its value must be an integer OR an explicit null.
  if (!isIntegerOrNull(entry.changeFromQuantity)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${where}.changeFromQuantity must be an integer or null`,
    );
  }
}

/**
 * Validate that `input` matches this adapter's operation shape EXACTLY: only
 * {name, reason, <opArray>}, with non-empty name/reason and a non-empty entry
 * array whose every entry is valid. A set-vs-adjust mismatch (wrong array field)
 * and any unexpected field are rejected here.
 */
function validateInputShape(
  operation: ShopifyInventoryOperation,
  input: Record<string, unknown>,
): void {
  const shape = SHAPE_BY_OPERATION[operation];
  if (!hasExactKeys(input, shape.inputKeys)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${operation} input must have exactly {${shape.inputKeys.join(", ")}}`,
    );
  }
  // This adapter verifies ONLY the "available" quantity (the verify read filters
  // quantities to names:["available"]), so the stored mutation MUST target
  // "available" too — any other name would be applied by the mutation but checked
  // against the wrong quantity on verification. Require the exact literal, never
  // merely a non-empty string.
  if (input.name !== "available") {
    throw new ShopifyInventoryAdapterBodyError(
      `${operation} input.name must be "available"`,
    );
  }
  if (!isNonEmptyString(input.reason)) {
    throw new ShopifyInventoryAdapterBodyError(
      `${operation} input.reason must be a non-empty string`,
    );
  }
  const entries = input[shape.arrayKey];
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ShopifyInventoryAdapterBodyError(
      `${operation} input.${shape.arrayKey} must be a non-empty array`,
    );
  }
  entries.forEach((entry, index) =>
    validateEntry(operation, shape, entry, index),
  );
}

/**
 * Parse and structurally validate a stored {key,input} body for `operation`.
 * Throws ShopifyInventoryAdapterBodyError on invalid JSON, a top-level shape other
 * than exactly {key,input}, an empty/non-string key, a non-object input, or an
 * input shape that does not match `operation`.
 */
function parseStoredInventoryBody(
  operation: ShopifyInventoryOperation,
  body: string,
): ParsedInventoryBody {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new ShopifyInventoryAdapterBodyError(
      `stored request body is not valid JSON: ${errorMessage(error)}`,
    );
  }
  if (!isRecord(raw)) {
    throw new ShopifyInventoryAdapterBodyError(
      "stored request body must be a JSON object",
    );
  }
  if (!hasExactKeys(raw, ["key", "input"])) {
    throw new ShopifyInventoryAdapterBodyError(
      "stored request body must have exactly {key, input}",
    );
  }
  if (!isNonEmptyString(raw.key)) {
    throw new ShopifyInventoryAdapterBodyError(
      "stored request body key must be a non-empty string",
    );
  }
  if (!isRecord(raw.input)) {
    throw new ShopifyInventoryAdapterBodyError(
      "stored request body input must be an object",
    );
  }
  validateInputShape(operation, raw.input);
  return { key: raw.key, input: raw.input, raw };
}

/**
 * Build one deterministic multi-alias verification query for a chunk of items.
 * Alias `item{i}` binds `$id{i}`/`$loc{i}` to items[i]'s inventory item and
 * location, so each alias is an independent item+location read (duplicate items
 * at different locations therefore never collide).
 */
function buildVerifyQuery(items: VerificationItem[]): {
  query: string;
  variables: Record<string, unknown>;
} {
  const variables: Record<string, unknown> = {};
  const declarations: string[] = [];
  const selections: string[] = [];
  items.forEach((item, index) => {
    const idVar = `id${index}`;
    const locVar = `loc${index}`;
    variables[idVar] = item.inventoryItemId;
    variables[locVar] = item.locationId;
    declarations.push(`$${idVar}: ID!`, `$${locVar}: ID!`);
    selections.push(
      `${aliasFor(index)}: inventoryItem(id: $${idVar}) {\n` +
        `      inventoryLevel(locationId: $${locVar}) {\n` +
        `        quantities(names: ["available"]) {\n` +
        `          name\n` +
        `          quantity\n` +
        `        }\n` +
        `      }\n` +
        `    }`,
    );
  });
  const query = `#graphql
  query QuadruInventoryVerifyLevels(${declarations.join(", ")}) {
    ${selections.join("\n    ")}
  }
`;
  return { query, variables };
}

/** The outcome of reading one alias node: an OBSERVED value (a finite-integer
 *  available quantity, or null for a LEGITIMATELY-ABSENT reading) or a MALFORMED
 *  signal (structural corruption) that fails the whole read closed. */
type AliasRead =
  | { kind: "OK"; value: number | null }
  | { kind: "MALFORMED"; reason: string };

/**
 * Extract the current "available" quantity for one alias node, distinguishing
 * legitimate ABSENCE (→ observed null) from structural CORRUPTION (→ MALFORMED,
 * which fails the whole read closed and is NEVER coerced into a fabricated null).
 *
 * Absence — any shape Shopify legitimately returns for "there is no available
 * quantity here" — reads as null:
 *  - an explicitly null alias node (the inventory item was not found);
 *  - an item whose OWN inventoryLevel is null (no level stocked at this location);
 *  - a level with an empty quantities array, or with no "available" entry;
 *  - an "available" entry whose quantity is explicitly null.
 *
 * Corruption — anything a well-formed response can never contain — is MALFORMED:
 *  - a non-record node or level;
 *  - a MISSING required property (inventoryLevel, quantities, or the available
 *    entry's quantity) as opposed to an explicit null;
 *  - a malformed quantity entry (a non-record, or a non-string name);
 *  - duplicate "available" entries;
 *  - an "available" quantity that is not a finite integer (wrong-type / fractional
 *    / non-finite).
 */
function readAvailable(node: unknown): AliasRead {
  // Absence: the item itself was not found (explicit null node).
  if (node === null) return { kind: "OK", value: null };
  if (!isRecord(node)) {
    return { kind: "MALFORMED", reason: "malformed inventory item node" };
  }
  // inventoryLevel must be a PRESENT own property — its absence is corruption,
  // whereas an explicit null is a legitimate "no level at this location" absence.
  if (!hasOwn(node, "inventoryLevel")) {
    return { kind: "MALFORMED", reason: "missing inventory level property" };
  }
  const level = node.inventoryLevel;
  if (level === null) return { kind: "OK", value: null };
  if (!isRecord(level)) {
    return { kind: "MALFORMED", reason: "malformed inventory level" };
  }
  // quantities must be a PRESENT own property AND an array. A missing/non-array
  // quantities is corruption; an empty array is a legitimate "nothing tracked".
  if (!hasOwn(level, "quantities")) {
    return { kind: "MALFORMED", reason: "missing quantities property" };
  }
  if (!Array.isArray(level.quantities)) {
    return { kind: "MALFORMED", reason: "malformed quantities" };
  }
  // Scan EVERY entry (never break early): a non-record / non-string-name entry is
  // a malformed entry, and a second "available" entry is a duplicate — both are
  // corruption. Well-formed entries with other names are simply ignored, since we
  // read only "available".
  let available: Record<string, unknown> | undefined;
  for (const entry of level.quantities) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      return { kind: "MALFORMED", reason: "malformed quantity entry" };
    }
    if (entry.name === "available") {
      if (available) {
        return { kind: "MALFORMED", reason: "duplicate available quantity" };
      }
      available = entry;
    }
  }
  // Absence: no "available" entry present (empty array or only other names).
  if (!available) return { kind: "OK", value: null };
  // The available entry's quantity must be a PRESENT own property — a missing
  // property is corruption; an explicit null is a legitimate absence.
  if (!hasOwn(available, "quantity")) {
    return { kind: "MALFORMED", reason: "missing available quantity property" };
  }
  const quantity = available.quantity;
  if (quantity === null) return { kind: "OK", value: null };
  // Available quantities are integers; wrong-type / fractional / non-finite is
  // corruption (Number.isInteger rejects NaN, ±Infinity, and fractionals).
  if (!isFiniteInteger(quantity)) {
    return { kind: "MALFORMED", reason: "non-integer available quantity" };
  }
  return { kind: "OK", value: quantity };
}

function resolveVerifyChunkSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_VERIFY_CHUNK_SIZE;
  if (!isFiniteInteger(value) || value < 1) {
    throw new Error(
      `verifyChunkSize must be a finite integer >= 1, got ${String(value)}`,
    );
  }
  return value;
}

/**
 * Construct the Shopify Admin adapter for one validated inventory operation. The
 * returned send/verify/replaceBodyKey are the ports runIdempotentInventoryMutation
 * injects. See the file header for the full fail-closed contract.
 */
export function createShopifyInventoryAdapter(
  admin: AdminGraphqlClient,
  operation: ShopifyInventoryOperation,
  options: ShopifyInventoryAdapterOptions = {},
): ShopifyInventoryAdapter {
  const mutation = MUTATION_BY_OPERATION[operation];
  if (!mutation) {
    // Fail closed at construction: an unsupported operation has no validated
    // mutation and must never reach a send.
    throw new Error(`unsupported Shopify inventory operation: ${operation}`);
  }
  // Fail closed at construction on a nonsensical chunk size (0/negative/fractional/
  // NaN/Infinity) rather than silently substituting a default.
  const verifyChunkSize = resolveVerifyChunkSize(options.verifyChunkSize);
  const throttle = options.throttle ?? {};

  // Route every physical GraphQL call for this adapter through the shared
  // throttle policy (to-do.md P2-9.3). It detects a top-level THROTTLED even
  // over an HTTP 200 and reschedules the resend from extensions.cost.throttleStatus.
  // `last` is the FINAL attempt's drained response (or null when that attempt
  // threw before answering), which the classification below reads instead of a
  // second response.json() — preserving every existing fail-closed outcome.
  function callShopify(
    query: string,
    variables: Record<string, unknown>,
    idempotency: "READ" | "IDEMPOTENT" | "NON_IDEMPOTENT",
    opName: string,
  ) {
    return runShopifyGraphql({
      admin,
      query,
      variables,
      operation: opName,
      idempotency,
      surface: throttle.surface,
      shop: throttle.shop,
      budget: throttle.budget,
      now: throttle.now,
      random: throttle.random,
      sleep: throttle.sleep,
      scheduleTimeout: throttle.scheduleTimeout,
      log: throttle.log,
    });
  }

  async function readChunk(
    items: VerificationItem[],
  ): Promise<VerificationReadResult> {
    const { query, variables } = buildVerifyQuery(items);
    // Absorb a THROTTLED verify read (reschedule + resend — a read never
    // double-applies) but keep the existing fail-closed contract for every
    // other outcome: a 5xx / transport / malformed read stays a single attempt
    // that fails the WHOLE read, exactly as before. NON_IDEMPOTENT selects
    // "retry THROTTLED only" without inventing a new rule.
    const { result, last } = await callShopify(
      query,
      variables,
      "NON_IDEMPOTENT",
      `${operation}:verify`,
    );
    if (!last) {
      return readFailed(
        `inventory verify transport error: ${throttleFailureMessage(result)}`,
      );
    }
    if (!last.ok) {
      return readFailed(`inventory verify HTTP ${last.status}`);
    }
    if (last.parseError) {
      return readFailed(
        `inventory verify unparseable response: ${last.parseError}`,
      );
    }
    const json = last.json;
    if (!isRecord(json)) {
      return readFailed("inventory verify response is not a JSON object");
    }
    if (json.errors !== undefined && json.errors !== null) {
      if (!isGraphqlErrorArray(json.errors)) {
        return readFailed("inventory verify malformed top-level GraphQL errors");
      }
      if (json.errors.length > 0) {
        return readFailed(
          `inventory verify GraphQL errors: ${describeGraphqlErrors(json.errors)}`,
        );
      }
    }
    if (!isRecord(json.data)) {
      return readFailed("inventory verify data is not an object");
    }
    const data = json.data;
    const actual: Array<number | null> = [];
    for (let index = 0; index < items.length; index++) {
      const alias = aliasFor(index);
      if (!hasOwn(data, alias)) {
        return readFailed(`inventory verify missing alias ${alias}`);
      }
      const read = readAvailable(data[alias]);
      if (read.kind === "MALFORMED") {
        return readFailed(`inventory verify ${read.reason} (${alias})`);
      }
      actual.push(read.value);
    }
    return { kind: "READ", actual };
  }

  return {
    async send(idempotencyKey, requestBody) {
      let parsed: ParsedInventoryBody;
      try {
        parsed = parseStoredInventoryBody(operation, requestBody);
      } catch (error) {
        // A corrupt/mismatched stored body is a LOCAL inconsistency detected
        // BEFORE any provider IO: nothing was sent and a resend cannot help. This
        // is NOT ambiguous — the runner marks INCONSISTENT with zero retry.
        return localInconsistent(
          `invalid stored request body: ${errorMessage(error)}`,
        );
      }
      if (parsed.key !== idempotencyKey) {
        return localInconsistent(
          "stored request body key does not match the supplied idempotency key",
        );
      }

      // EXACTLY the stored variables — never a rebuild. The mutation carries
      // @idempotent(key) and the ProviderOperation ledger row was recorded
      // before this send, so a resend cannot double-apply — that is the proof
      // the policy relies on. Idempotency is passed as NON_IDEMPOTENT on
      // purpose: resolving an AMBIGUOUS outcome is the LEDGER's job (the runner
      // reconciles + verifies), not this driver's, so the policy must retry ONLY
      // a THROTTLED here (a rate-limit rejection that provably did not land),
      // reschedule it from extensions.cost.throttleStatus, and leave every
      // ambiguous 5xx/transport outcome as a single attempt for the runner.
      const { result, last } = await callShopify(
        mutation,
        { input: parsed.input, key: parsed.key },
        "NON_IDEMPOTENT",
        operation,
      );

      if (!last) {
        // Thrown transport/timeout/abort, or a non-Response resolved value —
        // the mutation may have landed.
        return ambiguous(`transport error: ${throttleFailureMessage(result)}`);
      }

      let providerRequestId: string | null = null;
      try {
        providerRequestId = last.headers.get("x-request-id");
      } catch {
        providerRequestId = null;
      }

      if (!last.ok) {
        // No documented proof of non-landing for these mutations → fail closed.
        return ambiguous(
          `HTTP ${last.status} from Shopify inventory mutation`,
        );
      }

      if (last.parseError) {
        return ambiguous(`unparseable Shopify response: ${last.parseError}`);
      }

      const json = last.json;

      if (!isRecord(json)) {
        return ambiguous("Shopify response body is not a JSON object");
      }

      if (json.errors !== undefined && json.errors !== null) {
        if (!isGraphqlErrorArray(json.errors)) {
          return ambiguous("malformed top-level GraphQL errors");
        }
        if (json.errors.length > 0) {
          // A top-level GraphQL error over a 2xx is not proof of non-landing.
          return ambiguous(
            `top-level GraphQL errors: ${describeGraphqlErrors(json.errors)}`,
          );
        }
      }

      if (!isRecord(json.data)) {
        return ambiguous("missing or malformed response data");
      }

      const payload = json.data[operation];
      if (!isRecord(payload)) {
        return ambiguous("missing or malformed mutation payload");
      }

      const userErrors = payload.userErrors;
      if (!Array.isArray(userErrors) || !userErrors.every(isValidUserError)) {
        return ambiguous("missing or malformed userErrors");
      }

      // The only USER_ERRORS path: a cleanly-shaped payload. userErrors are passed
      // through VERBATIM for the runner's code-only classifier.
      return {
        kind: "USER_ERRORS",
        userErrors: userErrors as InventoryMutationUserError[],
        providerRequestId,
      };
    },

    async verify(items) {
      if (items.length === 0) return { kind: "READ", actual: [] };
      const actual: Array<number | null> = [];
      for (const group of chunk(items, verifyChunkSize)) {
        const result = await readChunk(group);
        // Any chunk failure fails the WHOLE read (fail closed — never partial).
        if (result.kind === "READ_FAILED") return result;
        actual.push(...result.actual);
      }
      return { kind: "READ", actual };
    },

    replaceBodyKey(storedBody, newKey) {
      // The fresh successor key must be a non-empty string; reject a corrupt/
      // mismatched body before a successor is minted; change ONLY the key. The
      // parsed input is preserved SEMANTICALLY — re-serialization may normalize the
      // byte layout (key order, whitespace, number/escape formatting), but the
      // input's meaning is unchanged.
      if (!isNonEmptyString(newKey)) {
        throw new ShopifyInventoryAdapterBodyError(
          "replacement idempotency key must be a non-empty string",
        );
      }
      const parsed = parseStoredInventoryBody(operation, storedBody);
      return JSON.stringify({ ...parsed.raw, key: newKey });
    },
  };
}
