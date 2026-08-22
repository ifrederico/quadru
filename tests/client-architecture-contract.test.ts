import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { classifyBulkSaveResult } from "../app/lib/bulk-save-result";
import { authorizeUrlFrom } from "../app/lib/authorization-url";

const source = (path: string) =>
  readFileSync(resolve(process.cwd(), path), "utf8");

describe("embedded client architecture", () => {
  it("owns the Shopify bootstrap once in the root document", () => {
    const root = source("app/root.tsx");
    const layout = source("app/routes/app.tsx");

    expect(root.match(/<script src=\{APP_BRIDGE_SRC\}/g)).toHaveLength(1);
    expect(root.match(/<script src=\{POLARIS_SRC\}/g)).toHaveLength(1);
    expect(layout).not.toContain("AppProvider");
    expect(layout).not.toContain("NavMenu");
    expect(layout).toContain("<s-app-nav>");
    // The Gift cards nav entry is parked (inside a JSX comment) while the
    // feature is paused, and a raw-source substring check cannot tell a
    // parked link from a live one. Restore an assertion on the link in the
    // release that unhides it.
    expect(layout).toContain("useShopifyNavigation()");
    expect(layout.match(/rel: "home"/g)).toHaveLength(1);
  });

  it("shares polling, redirect, and sequential queue control paths", () => {
    const home = source("app/routes/app._index.tsx");
    const square = source("app/routes/app.square.tsx");
    const bulkEdit = source("app/routes/app.square_.bulk-edit.tsx");
    const bulkImport = source("app/components/SquareBulkImport.tsx");

    expect(home).toContain("useRefreshStatusPolling(");
    expect(square).toContain("useRefreshStatusPolling(");
    expect(home).toContain("useTopLevelAuthorizationRedirect(");
    expect(square).toContain("useTopLevelAuthorizationRedirect(");
    expect(home).not.toContain("statusFetcher");
    expect(square).not.toContain("statusFetcher");
    expect(square).toContain("useSequentialFetcherQueue<");
    expect(bulkEdit).toContain("useSequentialFetcherQueue<");
    expect(bulkImport).toContain("useSequentialFetcherQueue<");
  });

  it("does not depend on hash-versioned Polaris internals", () => {
    const pickerSource =
      source("app/components/ChipPickerField.tsx") +
      source("app/components/SelectPopoverField.tsx");

    expect(pickerSource).not.toMatch(/--[st]-[a-z-]+-\d{5}/);
    expect(pickerSource).toContain("aria-pressed");
  });
});

describe("client response guards", () => {
  it("accepts only HTTPS authorization URLs", () => {
    expect(
      authorizeUrlFrom({
        authorizeUrl: "https://squareup.com/oauth2/authorize",
      }),
    ).toBe("https://squareup.com/oauth2/authorize");
    expect(
      authorizeUrlFrom({ authorizeUrl: "javascript:alert(1)" }),
    ).toBeNull();
    expect(authorizeUrlFrom({ authorizeUrl: 42 })).toBeNull();
  });

  it("validates both bulk-save union variants", () => {
    expect(
      classifyBulkSaveResult({
        saved: true,
        newVersion: "v2",
        refreshWarning: null,
      }),
    ).toEqual({ saved: true, newVersion: "v2", refreshWarning: null });

    expect(
      classifyBulkSaveResult({
        saved: false,
        error: "Changed elsewhere",
        code: "changed",
      }),
    ).toEqual({
      saved: false,
      error: "Changed elsewhere",
      code: "changed",
    });
  });

  it("rejects malformed or unrecognized bulk-save data", () => {
    const fallback = {
      saved: false,
      error: "Could not save this item to Square. Try again.",
      code: "unknown",
    };

    expect(
      classifyBulkSaveResult({ saved: true, refreshWarning: null }),
    ).toEqual(fallback);
    expect(
      classifyBulkSaveResult({
        saved: false,
        error: "No",
        code: "invented",
      }),
    ).toEqual(fallback);
  });
});
