import { describe, expect, it } from "vitest";

import {
  SEARCH_DEBOUNCE_MS,
  shouldReplaceSearchDraft,
} from "../app/lib/search-draft";

describe("debounced search drafts", () => {
  it("waits for a clear typing pause", () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(500);
  });

  it("keeps new text when the submitted request finishes", () => {
    expect(shouldReplaceSearchDraft("bamboo", "bamboo")).toBe(false);
  });

  it("accepts a URL value from an external navigation", () => {
    expect(shouldReplaceSearchDraft("", "bamboo")).toBe(true);
  });
});
