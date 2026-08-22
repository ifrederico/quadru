import { describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import {
  classifyFractionalSupport,
  isNonIntegralQuantity,
  planReconcilePreview,
  precisionImpliesFractional,
  UNSUPPORTED_FRACTIONAL_INVENTORY,
  type ReconcilePreviewLinkInput,
} from "../app/.server/shopify/inventory-sync";

function link(
  overrides: Partial<ReconcilePreviewLinkInput> = {},
): ReconcilePreviewLinkInput {
  return {
    variantLinkId: "link-1",
    squareQty: 9,
    shopifyQty: 5,
    measurementPrecision: null,
    ...overrides,
  };
}

describe("planReconcilePreview — SQUARE authority", () => {
  it("stages Square's count over Shopify's when they differ", () => {
    const [entry] = planReconcilePreview("SQUARE", [link()]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "change",
      fromQty: 5,
      toQty: 9,
    });
  });

  it("reports in_sync when both sides already hold the same count", () => {
    const [entry] = planReconcilePreview("SQUARE", [
      link({ squareQty: 5, shopifyQty: 5 }),
    ]);
    expect(entry.outcome).toBe("in_sync");
  });

  it("skips when Square has no count at the mapped location", () => {
    // Asserting a fabricated zero is the stock wipe reconcile refuses to
    // perform — the preview must mirror that refusal, not show 5 → 0.
    const [entry] = planReconcilePreview("SQUARE", [
      link({ squareQty: undefined }),
    ]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "skipped",
      fromQty: 5,
      toQty: null,
    });
  });

  it("still changes when Shopify has no level yet (initializes stock)", () => {
    const [entry] = planReconcilePreview("SQUARE", [
      link({ shopifyQty: undefined }),
    ]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "change",
      fromQty: null,
      toQty: 9,
    });
  });

  it("rejects a fractional Square count as UNSUPPORTED_FRACTIONAL_INVENTORY", () => {
    // A non-integral count can't round-trip through Shopify's integer stock,
    // so the baseline refuses to sync it instead of silently rounding to 9.
    const [entry] = planReconcilePreview("SQUARE", [
      link({ squareQty: 8.6, shopifyQty: 9 }),
    ]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "unsupported_fractional",
      fromQty: 9,
      toQty: null,
    });
  });

  it("rejects a fraction-permitting unit even when today's count is whole", () => {
    const [entry] = planReconcilePreview("SQUARE", [
      link({ squareQty: 4, shopifyQty: 1, measurementPrecision: 2 }),
    ]);
    expect(entry.outcome).toBe("unsupported_fractional");
    expect(entry.toQty).toBeNull();
  });

  it("treats precision 0 (whole-unit tracking) as supported", () => {
    const [entry] = planReconcilePreview("SQUARE", [
      link({ squareQty: 9, shopifyQty: 5, measurementPrecision: 0 }),
    ]);
    expect(entry.outcome).toBe("change");
  });
});

describe("planReconcilePreview — SHOPIFY authority", () => {
  it("stages Shopify's level over Square's when they differ", () => {
    const [entry] = planReconcilePreview("SHOPIFY", [link()]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "change",
      fromQty: 9,
      toQty: 5,
    });
  });

  it("skips when the item isn't stocked at the Shopify location", () => {
    const [entry] = planReconcilePreview("SHOPIFY", [
      link({ shopifyQty: undefined }),
    ]);
    expect(entry.outcome).toBe("skipped");
  });

  it("clamps negative Shopify availability at zero, like the assert", () => {
    const [entry] = planReconcilePreview("SHOPIFY", [
      link({ shopifyQty: -3, squareQty: 4 }),
    ]);
    expect(entry).toEqual({
      variantLinkId: "link-1",
      outcome: "change",
      fromQty: 4,
      toQty: 0,
    });
  });

  it("rejects a fraction-permitting variation regardless of authority", () => {
    // Shopify's level is a clean integer, but Square's unit permits fractions,
    // so the variation can never round-trip and is rejected in this mode too.
    const [entry] = planReconcilePreview("SHOPIFY", [
      link({ shopifyQty: 5, squareQty: 2, measurementPrecision: 3 }),
    ]);
    expect(entry.outcome).toBe("unsupported_fractional");
  });
});

describe("classifyFractionalSupport", () => {
  it("flags a non-integral Square count", () => {
    expect(
      classifyFractionalSupport({ squareQty: 2.5, measurementPrecision: null }),
    ).toBe(UNSUPPORTED_FRACTIONAL_INVENTORY);
  });

  it("flags a precision > 0 unit even with an integral count", () => {
    expect(
      classifyFractionalSupport({ squareQty: 10, measurementPrecision: 1 }),
    ).toBe(UNSUPPORTED_FRACTIONAL_INVENTORY);
  });

  it("supports a whole count with no unit or precision 0", () => {
    expect(
      classifyFractionalSupport({ squareQty: 10, measurementPrecision: null }),
    ).toBe("SUPPORTED");
    expect(
      classifyFractionalSupport({ squareQty: 10, measurementPrecision: 0 }),
    ).toBe("SUPPORTED");
  });

  it("supports an absent count when precision is integer-safe", () => {
    // Absence is not proof of fractions; only a known non-integral count is.
    expect(
      classifyFractionalSupport({
        squareQty: undefined,
        measurementPrecision: null,
      }),
    ).toBe("SUPPORTED");
  });
});

describe("fractional signal helpers", () => {
  it("isNonIntegralQuantity is true only for finite fractional numbers", () => {
    expect(isNonIntegralQuantity(1.5)).toBe(true);
    expect(isNonIntegralQuantity(2)).toBe(false);
    expect(isNonIntegralQuantity(0)).toBe(false);
    expect(isNonIntegralQuantity(null)).toBe(false);
    expect(isNonIntegralQuantity(undefined)).toBe(false);
    expect(isNonIntegralQuantity(Number.NaN)).toBe(false);
  });

  it("precisionImpliesFractional is true only for precision > 0", () => {
    expect(precisionImpliesFractional(1)).toBe(true);
    expect(precisionImpliesFractional(0)).toBe(false);
    expect(precisionImpliesFractional(null)).toBe(false);
    expect(precisionImpliesFractional(undefined)).toBe(false);
  });
});
