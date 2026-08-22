import { describe, expect, it } from "vitest";

import {
  CATALOG_SORT_FIELDS,
  compareCatalogSku,
  minSku,
  naturalCatalogSortDir,
} from "../app/lib/catalog-sort";

describe("minSku", () => {
  it("picks the minimum across non-null SKUs", () => {
    expect(minSku(["TEA-003", "TEA-001", "TEA-002"])).toBe("TEA-001");
  });

  it("selects with the same ordering compareCatalogSku sorts with", () => {
    // Punctuation is where localeCompare and code-unit `<` disagree: ICU
    // weighs "_" below letters, code units weigh it above. The displayed
    // minimum must be the value the comparator would rank first, or a row
    // shows one SKU and sorts by another (PR 109 review).
    const min = minSku(["A_1", "AA"]);
    expect(min).toBe("A_1");
    expect(compareCatalogSku(min, "AA", "asc")).toBeLessThan(0);
  });

  it("agrees with the comparator across whole products", () => {
    // Two products, sorted by their minSku with compareCatalogSku, must land
    // in the same order the comparator gives their individual minimums.
    const a = minSku(["A_1", "AA"]);
    const b = minSku(["AAA"]);
    expect(compareCatalogSku(a, b, "asc")).toBeLessThan(0);
  });

  it("ignores nulls mixed in with real SKUs", () => {
    expect(minSku([null, "TEA-002", null, "TEA-001"])).toBe("TEA-001");
  });

  it("returns null when every variant has no SKU", () => {
    expect(minSku([null, null])).toBeNull();
  });

  it("returns null for an empty list", () => {
    expect(minSku([])).toBeNull();
  });

  it("returns the single value when only one variant has a SKU", () => {
    expect(minSku([null, "TEA-004", null])).toBe("TEA-004");
  });
});

describe("compareCatalogSku", () => {
  it("orders alphabetically ascending", () => {
    expect(compareCatalogSku("TEA-001", "TEA-002", "asc")).toBeLessThan(0);
    expect(compareCatalogSku("TEA-002", "TEA-001", "asc")).toBeGreaterThan(0);
    expect(compareCatalogSku("TEA-001", "TEA-001", "asc")).toBe(0);
  });

  it("flips the order descending", () => {
    expect(compareCatalogSku("TEA-001", "TEA-002", "desc")).toBeGreaterThan(
      0,
    );
    expect(compareCatalogSku("TEA-002", "TEA-001", "desc")).toBeLessThan(0);
  });

  it("sorts a null SKU last, in both directions", () => {
    expect(compareCatalogSku(null, "TEA-001", "asc")).toBeGreaterThan(0);
    expect(compareCatalogSku("TEA-001", null, "asc")).toBeLessThan(0);
    expect(compareCatalogSku(null, "TEA-001", "desc")).toBeGreaterThan(0);
    expect(compareCatalogSku("TEA-001", null, "desc")).toBeLessThan(0);
  });

  it("treats two null SKUs as equal", () => {
    expect(compareCatalogSku(null, null, "asc")).toBe(0);
    expect(compareCatalogSku(null, null, "desc")).toBe(0);
  });
});

describe("CATALOG_SORT_FIELDS / naturalCatalogSortDir", () => {
  it("includes sku alongside the other catalog sort fields", () => {
    expect(CATALOG_SORT_FIELDS).toContain("sku");
  });

  it("sorts sku ascending by default, like the other non-date fields", () => {
    expect(naturalCatalogSortDir("sku")).toBe("asc");
  });
});
