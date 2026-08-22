import { describe, expect, it } from "vitest";

import {
  classifyShopifyInventoryUserErrors,
  INVENTORY_ADJUST_QUANTITIES_USER_ERROR_CODES,
  INVENTORY_SET_QUANTITIES_USER_ERROR_CODES,
  type ShopifyInventoryOperation,
  type ShopifyUserErrorClass,
} from "../app/.server/shopify/inventory-idempotency";

// Independent restatement of the approved precedence for a SINGLE documented
// code (the truth table, written from the spec — NOT copied from the classifier
// control flow) so the exhaustive loop below is a real cross-check.
function expectedSingleCodeClass(code: string): ShopifyUserErrorClass {
  if (code === "IDEMPOTENCY_KEY_PARAMETER_MISMATCH") return "INCONSISTENT";
  if (code === "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED") return "VERIFY";
  if (code === "CHANGE_FROM_QUANTITY_STALE") return "CAS_STALE";
  if (code === "IDEMPOTENCY_CONCURRENT_REQUEST") return "CONCURRENT";
  return "DEFINITIVE";
}

const OPS: Array<{
  operation: ShopifyInventoryOperation;
  codes: ReadonlySet<string>;
  size: number;
}> = [
  {
    operation: "inventorySetQuantities",
    codes: INVENTORY_SET_QUANTITIES_USER_ERROR_CODES,
    size: 17,
  },
  {
    operation: "inventoryAdjustQuantities",
    codes: INVENTORY_ADJUST_QUANTITIES_USER_ERROR_CODES,
    size: 20,
  },
];

describe("documented enum sets match the official 2026-07 code lists", () => {
  it("inventorySetQuantities has exactly the 17 documented codes", () => {
    expect(INVENTORY_SET_QUANTITIES_USER_ERROR_CODES.size).toBe(17);
  });
  it("inventoryAdjustQuantities has exactly the 20 documented codes", () => {
    expect(INVENTORY_ADJUST_QUANTITIES_USER_ERROR_CODES.size).toBe(20);
  });
});

describe.each(OPS)(
  "classifyShopifyInventoryUserErrors — exhaustive single-code table ($operation)",
  ({ operation, codes }) => {
    it.each([...codes])("%s → its documented class", (code) => {
      expect(
        classifyShopifyInventoryUserErrors(operation, [{ code }]),
      ).toBe(expectedSingleCodeClass(code));
    });
  },
);

describe("classifyShopifyInventoryUserErrors — the three idempotency codes", () => {
  it.each(OPS)(
    "PARAMETER_MISMATCH → INCONSISTENT ($operation)",
    ({ operation }) => {
      expect(
        classifyShopifyInventoryUserErrors(operation, [
          { code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH" },
        ]),
      ).toBe("INCONSISTENT");
    },
  );
  it.each(OPS)(
    "PREVIOUS_ATTEMPT_FAILED → VERIFY ($operation)",
    ({ operation }) => {
      expect(
        classifyShopifyInventoryUserErrors(operation, [
          { code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" },
        ]),
      ).toBe("VERIFY");
    },
  );
  it.each(OPS)("CONCURRENT_REQUEST → CONCURRENT ($operation)", ({ operation }) => {
    expect(
      classifyShopifyInventoryUserErrors(operation, [
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      ]),
    ).toBe("CONCURRENT");
  });
});

describe("classifyShopifyInventoryUserErrors — mixed-set precedence", () => {
  // INCONSISTENT dominates everything.
  it("PARAMETER_MISMATCH + PREVIOUS_FAILED + CONCURRENT → INCONSISTENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH" },
        { code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" },
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      ]),
    ).toBe("INCONSISTENT");
  });
  // An unknown code anywhere in the set is INCONSISTENT even beside definitives.
  it("definitive + unknown → INCONSISTENT (fail closed)", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "INVALID_INVENTORY_ITEM" },
        { code: "SOMETHING_NEW_SHOPIFY_ADDED" },
      ]),
    ).toBe("INCONSISTENT");
  });
  // VERIFY beats DEFINITIVE / CAS_STALE / CONCURRENT.
  it("PREVIOUS_FAILED + definitive → VERIFY", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" },
        { code: "INVALID_INVENTORY_ITEM" },
      ]),
    ).toBe("VERIFY");
  });
  it("PREVIOUS_FAILED + CHANGE_FROM_QUANTITY_STALE → VERIFY", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", [
        { code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" },
        { code: "CHANGE_FROM_QUANTITY_STALE" },
      ]),
    ).toBe("VERIFY");
  });
  // DEFINITIVE beats CAS_STALE and CONCURRENT.
  it("definitive + CONCURRENT → DEFINITIVE", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "INVALID_INVENTORY_ITEM" },
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      ]),
    ).toBe("DEFINITIVE");
  });
  it("definitive + CHANGE_FROM_QUANTITY_STALE → DEFINITIVE", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "INVALID_LOCATION" },
        { code: "CHANGE_FROM_QUANTITY_STALE" },
      ]),
    ).toBe("DEFINITIVE");
  });
  // CAS_STALE beats a concurrent tail.
  it("CHANGE_FROM_QUANTITY_STALE + CONCURRENT → CAS_STALE", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "CHANGE_FROM_QUANTITY_STALE" },
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      ]),
    ).toBe("CAS_STALE");
  });
  // CONCURRENT only when the ENTIRE set is concurrent.
  it("CONCURRENT + CONCURRENT → CONCURRENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", [
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
        { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      ]),
    ).toBe("CONCURRENT");
  });
});

describe("classifyShopifyInventoryUserErrors — message text never influences classification", () => {
  it("definitive code whose MESSAGE contains 'IDEMPOTEN' stays DEFINITIVE", () => {
    // The old substring classifier matched IDEMPOTEN in the message and treated
    // this as a benign idempotent replay. Code-only classification must not.
    const errors = [
      {
        code: "INVALID_INVENTORY_ITEM",
        message: "Request rejected (IDEMPOTENCY replay of a prior attempt)",
      },
    ];
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", errors),
    ).toBe("DEFINITIVE");
  });
  it("CONCURRENT code with an unrelated message stays CONCURRENT", () => {
    const errors = [
      { code: "IDEMPOTENCY_CONCURRENT_REQUEST", message: "please retry shortly" },
    ];
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", errors),
    ).toBe("CONCURRENT");
  });
});

describe("classifyShopifyInventoryUserErrors — missing / unknown / fabricated codes fail closed", () => {
  it("undefined code → INCONSISTENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [{}]),
    ).toBe("INCONSISTENT");
  });
  it("null code → INCONSISTENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: null },
      ]),
    ).toBe("INCONSISTENT");
  });
  it("empty-string code → INCONSISTENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "" },
      ]),
    ).toBe("INCONSISTENT");
  });
  it("fabricated unknown code → INCONSISTENT", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", [
        { code: "TOTALLY_MADE_UP_CODE" },
      ]),
    ).toBe("INCONSISTENT");
  });
});

describe("classifyShopifyInventoryUserErrors — operation-aware (a code valid for the OTHER op is unknown)", () => {
  // SERVICE_UNAVAILABLE is adjust-only.
  it("SERVICE_UNAVAILABLE → DEFINITIVE for adjust, INCONSISTENT for set", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", [
        { code: "SERVICE_UNAVAILABLE" },
      ]),
    ).toBe("DEFINITIVE");
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "SERVICE_UNAVAILABLE" },
      ]),
    ).toBe("INCONSISTENT");
  });
  // INVALID_NAME is set-only (adjust uses INVALID_QUANTITY_NAME).
  it("INVALID_NAME → DEFINITIVE for set, INCONSISTENT for adjust", () => {
    expect(
      classifyShopifyInventoryUserErrors("inventorySetQuantities", [
        { code: "INVALID_NAME" },
      ]),
    ).toBe("DEFINITIVE");
    expect(
      classifyShopifyInventoryUserErrors("inventoryAdjustQuantities", [
        { code: "INVALID_NAME" },
      ]),
    ).toBe("INCONSISTENT");
  });
});

describe("classifyShopifyInventoryUserErrors — no errors", () => {
  it.each(OPS)("empty set → SUCCESS ($operation)", ({ operation }) => {
    expect(classifyShopifyInventoryUserErrors(operation, [])).toBe("SUCCESS");
  });
});
