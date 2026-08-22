// P1-1.3 checkpoint B2b-1 — the standalone Shopify Admin adapter that provides
// the idempotent runner's injected send / verify / replaceBodyKey ports.
//
// The adapter takes an AdminGraphqlClient directly (no Prisma, no ledger), so
// these tests inject a plain vi.fn() graphql client and assert on exactly what it
// was called with and what the adapter returns. Coverage: both mutations, exact
// stored key/body, LOCAL_INCONSISTENT for every pre-IO body/key failure (never a
// send, never AMBIGUOUS), AMBIGUOUS for every ambiguous provider-response class
// (thrown, malformed Response, non-2xx, unparseable, null/string/array JSON,
// malformed top-level errors, missing/malformed payload/userErrors), verbatim
// passthrough of documented AND unknown userError codes, ordered multi-item and
// duplicate-item/different-location verification, chunk boundary + failure,
// verify that distinguishes ABSENCE (observed null: null alias, null level, empty/
// absent "available" entry, explicit null quantity) from CORRUPTION (READ_FAILED:
// missing alias, missing required property, malformed/duplicate entry, wrong-type/
// fractional/non-finite quantity), the required input.name === "available" guard,
// the verifyChunkSize option guard, and the strict replaceBodyKey invariants.
import { describe, expect, it, vi } from "vitest";

import type { AdminGraphqlClient } from "../app/.server/shopify-products";
import type { VerificationItem } from "../app/.server/provider-operation-ledger";
import {
  createShopifyInventoryAdapter,
  ShopifyInventoryAdapterBodyError,
} from "../app/.server/shopify/idempotent-inventory-adapter";

const ITEM_A = "gid://shopify/InventoryItem/1";
const ITEM_B = "gid://shopify/InventoryItem/2";
const ITEM_C = "gid://shopify/InventoryItem/3";
const LOC_X = "gid://shopify/Location/1";
const LOC_Y = "gid://shopify/Location/2";
const LOC_Z = "gid://shopify/Location/3";

type GraphqlMock = ReturnType<typeof vi.fn>;
type GraphqlCall = [string, { variables?: Record<string, unknown> } | undefined];

function makeAdmin(): { admin: AdminGraphqlClient; graphql: GraphqlMock } {
  const graphql = vi.fn();
  return { admin: { graphql } as unknown as AdminGraphqlClient, graphql };
}

function calls(graphql: GraphqlMock): GraphqlCall[] {
  return graphql.mock.calls as unknown as GraphqlCall[];
}

function jsonResponse(
  body: unknown,
  { status = 200, requestId }: { status?: number; requestId?: string } = {},
): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (requestId) headers["x-request-id"] = requestId;
  return new Response(JSON.stringify(body), { status, headers });
}

/** A Response-like whose json() resolves the given value WITHOUT a JSON round-trip.
 *  Needed to exercise the non-finite-quantity branch: JSON.stringify(NaN|Infinity)
 *  normalizes to null, so a real jsonResponse could never carry a non-finite
 *  number into readAvailable. */
function rawResponse(jsonValue: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => jsonValue,
  } as unknown as Response;
}

interface UserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

function mutationResponse(
  operation: "inventorySetQuantities" | "inventoryAdjustQuantities",
  userErrors: UserError[],
  opts: { status?: number; requestId?: string } = {},
): Response {
  return jsonResponse(
    { data: { [operation]: { inventoryAdjustmentGroup: null, userErrors } } },
    opts,
  );
}

/** An `inventoryItem` alias node with a single finite "available" quantity. */
function levelNode(available: number) {
  return {
    inventoryLevel: { quantities: [{ name: "available", quantity: available }] },
  };
}

// -----------------------------------------------------------------------
// Fixtures: the exact stored {key,input} bodies the ledger persists. Per the
// 2026-07 schema every entry carries a mandatory changeFromQuantity (int|null).
// -----------------------------------------------------------------------

const SET_INPUT = {
  name: "available",
  reason: "correction",
  quantities: [
    { inventoryItemId: ITEM_A, locationId: LOC_X, quantity: 5, changeFromQuantity: 3 },
    { inventoryItemId: ITEM_B, locationId: LOC_Y, quantity: 8, changeFromQuantity: null },
  ],
};
const SET_KEY = "set-key-1";
const SET_BODY = JSON.stringify({ key: SET_KEY, input: SET_INPUT });

const ADJUST_INPUT = {
  name: "available",
  reason: "correction",
  changes: [
    { delta: 2, inventoryItemId: ITEM_A, locationId: LOC_X, changeFromQuantity: null },
  ],
};
const ADJUST_KEY = "adjust-key-1";
const ADJUST_BODY = JSON.stringify({ key: ADJUST_KEY, input: ADJUST_INPUT });

// =======================================================================
// send — the mutation path
// =======================================================================

describe("createShopifyInventoryAdapter.send — mutation dispatch", () => {
  it("sends inventorySetQuantities with EXACTLY the stored variables", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(mutationResponse("inventorySetQuantities", []));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toEqual({
      kind: "USER_ERRORS",
      userErrors: [],
      providerRequestId: null,
    });
    expect(graphql).toHaveBeenCalledTimes(1);
    const [doc, opts] = calls(graphql)[0];
    expect(doc).toContain("inventorySetQuantities(input: $input) @idempotent(key: $key)");
    // The variables are the parsed stored body verbatim — never a rebuild.
    expect(opts?.variables).toEqual({ input: SET_INPUT, key: SET_KEY });
  });

  it("sends inventoryAdjustQuantities with EXACTLY the stored variables", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(mutationResponse("inventoryAdjustQuantities", []));
    const adapter = createShopifyInventoryAdapter(admin, "inventoryAdjustQuantities");

    const result = await adapter.send(ADJUST_KEY, ADJUST_BODY);

    expect(result).toEqual({
      kind: "USER_ERRORS",
      userErrors: [],
      providerRequestId: null,
    });
    const [doc, opts] = calls(graphql)[0];
    expect(doc).toContain("inventoryAdjustQuantities(input: $input) @idempotent(key: $key)");
    expect(opts?.variables).toEqual({ input: ADJUST_INPUT, key: ADJUST_KEY });
  });

  it("captures Shopify's x-request-id as providerRequestId", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      mutationResponse("inventorySetQuantities", [], { requestId: "req-abc" }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toMatchObject({ kind: "USER_ERRORS", providerRequestId: "req-abc" });
  });

  it("constructing with an unsupported operation fails closed", () => {
    const { admin } = makeAdmin();
    expect(() =>
      createShopifyInventoryAdapter(
        admin,
        "inventoryDeleteEverything" as unknown as "inventorySetQuantities",
      ),
    ).toThrow(/unsupported Shopify inventory operation/);
  });
});

describe("createShopifyInventoryAdapter — verifyChunkSize option guard (fail closed at construction)", () => {
  it("accepts undefined (default) and a finite integer >= 1", () => {
    const { admin } = makeAdmin();
    expect(() => createShopifyInventoryAdapter(admin, "inventorySetQuantities")).not.toThrow();
    expect(() =>
      createShopifyInventoryAdapter(admin, "inventorySetQuantities", { verifyChunkSize: 1 }),
    ).not.toThrow();
    expect(() =>
      createShopifyInventoryAdapter(admin, "inventorySetQuantities", { verifyChunkSize: 50 }),
    ).not.toThrow();
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("throws on a %s verifyChunkSize", (_label, value) => {
    const { admin } = makeAdmin();
    expect(() =>
      createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
        verifyChunkSize: value,
      }),
    ).toThrow(/verifyChunkSize must be a finite integer/);
  });
});

describe("createShopifyInventoryAdapter.send — userError passthrough (NOT classified)", () => {
  it("passes documented AND unknown userError codes through verbatim", async () => {
    const { admin, graphql } = makeAdmin();
    const userErrors: UserError[] = [
      { code: "CHANGE_FROM_QUANTITY_STALE", field: ["input", "quantities", "0"], message: "stale" },
      { code: "IDEMPOTENCY_CONCURRENT_REQUEST", field: null, message: "concurrent" },
      { code: "SOME_FUTURE_UNDOCUMENTED_CODE", field: [], message: "who knows" },
      { code: null, field: null, message: "codeless" },
    ];
    graphql.mockResolvedValue(mutationResponse("inventorySetQuantities", userErrors));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    // The adapter must NOT interpret codes — that is the runner's classifier.
    expect(result).toEqual({
      kind: "USER_ERRORS",
      userErrors,
      providerRequestId: null,
    });
  });
});

describe("createShopifyInventoryAdapter.send — pre-IO body validation (LOCAL_INCONSISTENT, nothing sent)", () => {
  it("LOCAL_INCONSISTENT when the supplied key does not match the stored body key", async () => {
    const { admin, graphql } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send("some-other-key", SET_BODY);

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });

  it("LOCAL_INCONSISTENT on malformed stored JSON, nothing sent", async () => {
    const { admin, graphql } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, "<<not json>>");

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });

  it.each([
    ["null JSON body", "null"],
    ["string JSON body", '"just a string"'],
    ["array JSON body", "[1,2,3]"],
  ])("LOCAL_INCONSISTENT on a %s, nothing sent", async (_label, body) => {
    const { admin, graphql } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, body);

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });

  it("LOCAL_INCONSISTENT when the body shape is for the OTHER operation (mismatched operation/body)", async () => {
    const { admin, graphql } = makeAdmin();
    // A set adapter handed an adjust-shaped body (has changes, no quantities).
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(ADJUST_KEY, ADJUST_BODY);

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });

  it("LOCAL_INCONSISTENT when input.name is a non-empty string other than \"available\"", async () => {
    const { admin, graphql } = makeAdmin();
    // The adapter verifies only the "available" quantity, so a mutation targeting
    // any other quantity name must be rejected pre-IO — a non-empty string is NOT
    // enough.
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    const body = JSON.stringify({
      key: "k",
      input: { name: "on_hand", reason: "r", quantities: SET_INPUT.quantities },
    });

    const result = await adapter.send("k", body);

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });

  // Every strict stored-intent violation is a pre-IO LOCAL_INCONSISTENT with no send.
  it.each([
    [
      "an unexpected top-level field",
      JSON.stringify({ key: "k", input: SET_INPUT, extra: 1 }),
    ],
    [
      "an empty key",
      JSON.stringify({ key: "", input: SET_INPUT }),
    ],
    [
      "a missing input.name",
      JSON.stringify({ key: "k", input: { reason: "r", quantities: SET_INPUT.quantities } }),
    ],
    [
      "an empty input.reason",
      JSON.stringify({ key: "k", input: { name: "available", reason: "", quantities: SET_INPUT.quantities } }),
    ],
    [
      "an empty quantities array",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [] } }),
    ],
    [
      "an unexpected field inside input",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: SET_INPUT.quantities, referenceDocumentUri: "x" } }),
    ],
    [
      "a non-string inventoryItemId",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: 7, locationId: LOC_X, quantity: 5, changeFromQuantity: 3 }] } }),
    ],
    [
      "an empty locationId",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: ITEM_A, locationId: "", quantity: 5, changeFromQuantity: 3 }] } }),
    ],
    [
      "a fractional quantity",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: ITEM_A, locationId: LOC_X, quantity: 5.5, changeFromQuantity: 3 }] } }),
    ],
    [
      "a missing changeFromQuantity field",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: ITEM_A, locationId: LOC_X, quantity: 5 }] } }),
    ],
    [
      "a fractional changeFromQuantity",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: ITEM_A, locationId: LOC_X, quantity: 5, changeFromQuantity: 3.5 }] } }),
    ],
    [
      "an unexpected entry field",
      JSON.stringify({ key: "k", input: { name: "available", reason: "r", quantities: [{ inventoryItemId: ITEM_A, locationId: LOC_X, quantity: 5, changeFromQuantity: 3, extra: 1 }] } }),
    ],
  ])("LOCAL_INCONSISTENT on %s, nothing sent", async (_label, body) => {
    const { admin, graphql } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send("k", body);

    expect(result.kind).toBe("LOCAL_INCONSISTENT");
    expect(graphql).not.toHaveBeenCalled();
  });
});

describe("createShopifyInventoryAdapter.send — provider-response classification (fail closed → AMBIGUOUS)", () => {
  it("AMBIGUOUS on a thrown transport error (may have landed)", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockRejectedValue(new Error("socket hang up"));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toEqual({
      kind: "AMBIGUOUS",
      reason: expect.stringContaining("socket hang up"),
    });
  });

  it("AMBIGUOUS when the transport resolves a non-Response object", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue({} as unknown as Response);
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toMatchObject({ kind: "AMBIGUOUS" });
  });

  it("AMBIGUOUS on any HTTP non-2xx (no documented proof of non-landing)", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(new Response("boom", { status: 500 }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toMatchObject({ kind: "AMBIGUOUS" });
    expect((result as { reason: string }).reason).toContain("500");
  });

  it("AMBIGUOUS on a 2xx with an unparseable body", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      new Response("<<not json>>", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it.each([
    ["null JSON", null],
    ["string JSON", "hello"],
    ["array JSON", [1, 2, 3]],
  ])("AMBIGUOUS when the response body is %s", async (_label, body) => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse(body));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it("AMBIGUOUS on a top-level GraphQL error over a 2xx", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ errors: [{ message: "Throttled" }], data: null }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result).toMatchObject({ kind: "AMBIGUOUS" });
    expect((result as { reason: string }).reason).toContain("Throttled");
  });

  it("AMBIGUOUS when top-level errors is present but not an array", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ errors: "boom", data: { inventorySetQuantities: { userErrors: [] } } }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it("AMBIGUOUS when the data object is malformed (not a record)", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse({ data: [] }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it("AMBIGUOUS when the mutation payload is absent", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse({ data: {} }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it("AMBIGUOUS when the payload is present but null", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ data: { inventorySetQuantities: null } }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it("AMBIGUOUS when userErrors is not an array", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ data: { inventorySetQuantities: { userErrors: "nope" } } }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });

  it.each([
    ["a non-object element", { data: { inventorySetQuantities: { userErrors: [{ code: "OK" }, "not-an-object"] } } }],
    ["a null element", { data: { inventorySetQuantities: { userErrors: [null] } } }],
    ["a non-string code", { data: { inventorySetQuantities: { userErrors: [{ code: 42 }] } } }],
    ["a non-array field", { data: { inventorySetQuantities: { userErrors: [{ code: "X", field: "input" }] } } }],
  ])("AMBIGUOUS when userErrors has %s (malformed)", async (_label, body) => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse(body));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
  });
});

// =======================================================================
// verify — the ordered, chunked, aliased read path
// =======================================================================

function items(...pairs: Array<[string, string]>): VerificationItem[] {
  return pairs.map(([inventoryItemId, locationId], i) => ({
    variantLinkId: `link-${i}`,
    inventoryItemId,
    locationId,
    base: null,
    target: 0,
  }));
}

describe("createShopifyInventoryAdapter.verify — ordered aliased reads", () => {
  it("reads many items in ONE aliased request, mapped by input index", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({
        data: {
          item0: levelNode(5),
          item1: levelNode(7),
          item2: levelNode(9),
        },
      }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(
      items([ITEM_A, LOC_X], [ITEM_B, LOC_Y], [ITEM_C, LOC_Z]),
    );

    expect(result).toEqual({ kind: "READ", actual: [5, 7, 9] });
    // ONE request for three items — never one request per item.
    expect(graphql).toHaveBeenCalledTimes(1);
    const [doc, opts] = calls(graphql)[0];
    expect(doc).toContain('quantities(names: ["available"])');
    expect(doc).toContain("item0: inventoryItem(id: $id0)");
    expect(doc).toContain("item2: inventoryItem(id: $id2)");
    expect(opts?.variables).toEqual({
      id0: ITEM_A,
      loc0: LOC_X,
      id1: ITEM_B,
      loc1: LOC_Y,
      id2: ITEM_C,
      loc2: LOC_Z,
    });
  });

  it("resolves the SAME item at DIFFERENT locations independently", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ data: { item0: levelNode(11), item1: levelNode(22) } }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X], [ITEM_A, LOC_Y]));

    expect(result).toEqual({ kind: "READ", actual: [11, 22] });
    const [, opts] = calls(graphql)[0];
    // Same inventory item, but each alias carries its own location.
    expect(opts?.variables).toEqual({
      id0: ITEM_A,
      loc0: LOC_X,
      id1: ITEM_A,
      loc1: LOC_Y,
    });
  });

  it("empty items reads nothing and issues no request", async () => {
    const { admin, graphql } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify([]);

    expect(result).toEqual({ kind: "READ", actual: [] });
    expect(graphql).not.toHaveBeenCalled();
  });

  it("an EXPLICITLY null alias is an observed null (inventory item not found)", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ data: { item0: null, item1: levelNode(7) } }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X], [ITEM_B, LOC_Y]));

    expect(result).toEqual({ kind: "READ", actual: [null, 7] });
  });
});

describe("createShopifyInventoryAdapter.verify — bounded chunking", () => {
  it("splits into bounded chunks and concatenates results in order", async () => {
    const { admin, graphql } = makeAdmin();
    graphql
      .mockResolvedValueOnce(
        jsonResponse({ data: { item0: levelNode(10), item1: levelNode(20) } }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: { item0: levelNode(30) } }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      verifyChunkSize: 2,
    });

    const result = await adapter.verify(
      items([ITEM_A, LOC_X], [ITEM_B, LOC_Y], [ITEM_C, LOC_Z]),
    );

    expect(result).toEqual({ kind: "READ", actual: [10, 20, 30] });
    expect(graphql).toHaveBeenCalledTimes(2);
    // Chunk 1 carries two aliases; chunk 2 restarts alias/var numbering at 0.
    expect(calls(graphql)[0][1]?.variables).toEqual({
      id0: ITEM_A,
      loc0: LOC_X,
      id1: ITEM_B,
      loc1: LOC_Y,
    });
    expect(calls(graphql)[1][1]?.variables).toEqual({ id0: ITEM_C, loc0: LOC_Z });
  });
});

describe("createShopifyInventoryAdapter.verify — any chunk failure fails the WHOLE read (fail closed)", () => {
  it("READ_FAILED on a thrown transport error, short-circuiting later chunks", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockRejectedValueOnce(new Error("read socket reset"));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      verifyChunkSize: 2,
    });

    const result = await adapter.verify(
      items([ITEM_A, LOC_X], [ITEM_B, LOC_Y], [ITEM_C, LOC_Z]),
    );

    expect(result).toMatchObject({ kind: "READ_FAILED" });
    // First chunk failed → the second chunk is never attempted.
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("READ_FAILED when a LATER chunk returns a non-2xx", async () => {
    const { admin, graphql } = makeAdmin();
    graphql
      .mockResolvedValueOnce(
        jsonResponse({ data: { item0: levelNode(10), item1: levelNode(20) } }),
      )
      .mockResolvedValueOnce(new Response("boom", { status: 503 }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      verifyChunkSize: 2,
    });

    const result = await adapter.verify(
      items([ITEM_A, LOC_X], [ITEM_B, LOC_Y], [ITEM_C, LOC_Z]),
    );

    expect(result).toMatchObject({ kind: "READ_FAILED" });
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("READ_FAILED on an unparseable read response", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      new Response("<<not json>>", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });

  it("READ_FAILED on a top-level GraphQL error in the read", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({ errors: [{ message: "Field error" }], data: null }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });

  it("READ_FAILED when the read data is not a record", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse({ data: null }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });

  it("READ_FAILED when an expected alias is MISSING from the response", async () => {
    const { admin, graphql } = makeAdmin();
    // Two items requested, only item0 returned → item1 alias missing.
    graphql.mockResolvedValue(jsonResponse({ data: { item0: levelNode(5) } }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X], [ITEM_B, LOC_Y]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });

  it.each([
    ["a non-record node", { item0: "just a string" }],
    ["a missing inventoryLevel property", { item0: {} }],
    ["a non-record inventoryLevel", { item0: { inventoryLevel: 7 } }],
    ["a missing quantities property", { item0: { inventoryLevel: {} } }],
    ["a non-array quantities", { item0: { inventoryLevel: { quantities: "nope" } } }],
    ["a malformed (non-record) quantity entry", { item0: { inventoryLevel: { quantities: ["available"] } } }],
    ["a quantity entry with a non-string name", { item0: { inventoryLevel: { quantities: [{ name: 5, quantity: 5 }] } } }],
    [
      "duplicate available entries",
      { item0: { inventoryLevel: { quantities: [{ name: "available", quantity: 5 }, { name: "available", quantity: 6 }] } } },
    ],
    ["a missing quantity property on the available entry", { item0: { inventoryLevel: { quantities: [{ name: "available" }] } } }],
    ["a wrong-type available quantity", { item0: { inventoryLevel: { quantities: [{ name: "available", quantity: "5" }] } } }],
    ["a fractional available quantity", { item0: { inventoryLevel: { quantities: [{ name: "available", quantity: 5.5 }] } } }],
  ])("READ_FAILED on %s (corruption, never a fabricated null)", async (_label, data) => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse({ data }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });

  it("READ_FAILED on a non-finite (NaN) available quantity (never a fabricated null)", async () => {
    const { admin, graphql } = makeAdmin();
    // NaN/Infinity cannot survive a JSON round-trip (they serialize to null), so a
    // raw Response-like delivers the non-finite value straight into readAvailable.
    graphql.mockResolvedValue(
      rawResponse({
        data: { item0: { inventoryLevel: { quantities: [{ name: "available", quantity: Number.NaN }] } } },
      }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toMatchObject({ kind: "READ_FAILED" });
  });
});

describe("createShopifyInventoryAdapter.verify — legitimate ABSENCE reads as null (never READ_FAILED)", () => {
  it.each([
    ["a record whose own inventoryLevel is null (no level at the location)", { item0: { inventoryLevel: null } }],
    ["a level with an empty quantities array", { item0: { inventoryLevel: { quantities: [] } } }],
    ["a level with no available entry (only other names)", { item0: { inventoryLevel: { quantities: [{ name: "incoming", quantity: 4 }] } } }],
    ["an available entry with an explicit null quantity", { item0: { inventoryLevel: { quantities: [{ name: "available", quantity: null }] } } }],
  ])("READ [null] on %s (absence, not corruption)", async (_label, data) => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(jsonResponse({ data }));
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X]));

    expect(result).toEqual({ kind: "READ", actual: [null] });
  });

  it("mixes an absent reading and a present one, preserving order", async () => {
    const { admin, graphql } = makeAdmin();
    graphql.mockResolvedValue(
      jsonResponse({
        data: { item0: { inventoryLevel: null }, item1: levelNode(7) },
      }),
    );
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const result = await adapter.verify(items([ITEM_A, LOC_X], [ITEM_B, LOC_Y]));

    expect(result).toEqual({ kind: "READ", actual: [null, 7] });
  });
});

// =======================================================================
// replaceBodyKey — the fresh-successor body invariants
// =======================================================================

describe("createShopifyInventoryAdapter.replaceBodyKey — strict invariants", () => {
  it("changes ONLY the key and preserves the stored input verbatim (set)", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");

    const original = JSON.parse(SET_BODY);
    const next = JSON.parse(adapter.replaceBodyKey(SET_BODY, "fresh-key"));

    expect(next.key).toBe("fresh-key");
    expect(next.input).toEqual(SET_INPUT);
    // Nothing else appears or disappears, and the ONLY difference is the key.
    expect(Object.keys(next).sort()).toEqual(["input", "key"]);
    expect({ ...next, key: original.key }).toEqual(original);
  });

  it("changes ONLY the key and preserves the stored input verbatim (adjust)", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventoryAdjustQuantities");

    const next = JSON.parse(adapter.replaceBodyKey(ADJUST_BODY, "fresh-key"));

    expect(next.key).toBe("fresh-key");
    expect(next.input).toEqual(ADJUST_INPUT);
  });

  it("rejects an empty replacement key", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    expect(() => adapter.replaceBodyKey(SET_BODY, "")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects invalid JSON", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    expect(() => adapter.replaceBodyKey("<<bad>>", "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects a body with an unexpected top-level field", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    const body = JSON.stringify({ key: "k1", input: SET_INPUT, extra: 1 });
    expect(() => adapter.replaceBodyKey(body, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects a body missing its key", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    const body = JSON.stringify({ input: SET_INPUT });
    expect(() => adapter.replaceBodyKey(body, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects a body missing its input", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    const body = JSON.stringify({ key: "k1" });
    expect(() => adapter.replaceBodyKey(body, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects an input shape that does not match the operation", () => {
    const { admin } = makeAdmin();
    // A set adapter must reject an adjust-shaped body (mismatched operation/body).
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    expect(() => adapter.replaceBodyKey(ADJUST_BODY, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it('rejects an input.name other than "available" (no successor minted)', () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities");
    const body = JSON.stringify({
      key: "k1",
      input: { name: "on_hand", reason: "correction", quantities: SET_INPUT.quantities },
    });
    expect(() => adapter.replaceBodyKey(body, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });

  it("rejects an invalid entry within an otherwise well-formed input", () => {
    const { admin } = makeAdmin();
    const adapter = createShopifyInventoryAdapter(admin, "inventoryAdjustQuantities");
    const body = JSON.stringify({
      key: "k",
      input: {
        name: "available",
        reason: "correction",
        changes: [{ inventoryItemId: ITEM_A, locationId: LOC_X }], // no delta / changeFromQuantity
      },
    });
    expect(() => adapter.replaceBodyKey(body, "k")).toThrow(
      ShopifyInventoryAdapterBodyError,
    );
  });
});
