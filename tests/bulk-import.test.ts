import { describe, expect, it } from "vitest";

import { classifyImportResult } from "../app/lib/bulk-import";

describe("classifyImportResult", () => {
  it("maps a successful import", () => {
    expect(
      classifyImportResult({
        imported: true,
        productTitle: "Ceramic Mug",
        imageWarning: null,
      }),
    ).toEqual({ status: "imported" });
  });

  it("maps flagged blocker text (the action's 422 branch) to blocked", () => {
    expect(
      classifyImportResult({ importBlocked: true, importError: "Missing SKU" }),
    ).toEqual({
      status: "blocked",
      reason: "Missing SKU",
    });
  });

  it("maps the already-imported blocker to blocked with its own reason", () => {
    const reason = 'Already imported to Shopify as "Ceramic Mug"';
    expect(
      classifyImportResult({ importBlocked: true, importError: reason }),
    ).toEqual({
      status: "blocked",
      reason,
    });
  });

  it("maps an unflagged importError (a failed attempt) to failed, not blocked", () => {
    expect(
      classifyImportResult({ importError: "Could not import this item. Try again." }),
    ).toEqual({
      status: "failed",
      reason: "Could not import this item. Try again.",
    });
    expect(
      classifyImportResult({
        importError: "This item no longer exists in the library.",
      }),
    ).toEqual({
      status: "failed",
      reason: "This item no longer exists in the library.",
    });
  });

  it("maps shopifyWritePermissionRequired to abort", () => {
    expect(
      classifyImportResult({ shopifyWritePermissionRequired: true }),
    ).toEqual({ status: "abort" });
  });

  it("maps ok:false to failed", () => {
    expect(classifyImportResult({ ok: false })).toEqual({
      status: "failed",
      reason: "Could not import this item. Try again.",
    });
  });

  it("maps undefined, null, and garbage input to failed", () => {
    const expected = {
      status: "failed",
      reason: "Could not import this item. Try again.",
    };
    expect(classifyImportResult(undefined)).toEqual(expected);
    expect(classifyImportResult(null)).toEqual(expected);
    expect(classifyImportResult("not an object")).toEqual(expected);
    expect(classifyImportResult(42)).toEqual(expected);
    expect(classifyImportResult({})).toEqual(expected);
  });
});
