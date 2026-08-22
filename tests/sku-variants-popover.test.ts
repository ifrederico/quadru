// What the SKU cell's disclosure markup has to say, server-rendered. The
// button must name its product and point at its popover before any script
// runs, and the popover must list every variant with honest fallbacks: a
// variant with no SKU says "No SKU" instead of vanishing, so the popover
// can never make a partial-coverage product look fully covered.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  SkuVariantsButton,
  SkuVariantsPopover,
} from "../app/components/SkuVariantsPopover";

describe("SkuVariantsButton", () => {
  const markup = renderToStaticMarkup(
    createElement(
      SkuVariantsButton,
      { popoverId: "catalog-sku-popover-42", productName: "Earl Grey" },
      "TEA-001 +3",
    ),
  );

  it("labels itself with the product and targets its popover", () => {
    expect(markup).toContain('aria-label="Show the SKUs of Earl Grey"');
    expect(markup).toContain('commandfor="catalog-sku-popover-42"');
    expect(markup).toContain('command="--show"');
  });

  it("reserves the chevron's space and hides it from readers", () => {
    // The chevron is decorative (the aria-label already says "opens") and
    // always present in the layout; CSS only fades it in on hover/focus.
    expect(markup).toContain('class="sku-variants-chevron" aria-hidden="true"');
  });

  it("keeps the summary text in its own truncating span", () => {
    expect(markup).toContain('class="sku-variants-button-text"');
    expect(markup).toContain("TEA-001 +3");
  });
});

describe("SkuVariantsPopover", () => {
  const markup = renderToStaticMarkup(
    createElement(SkuVariantsPopover, {
      popoverId: "catalog-sku-popover-42",
      entries: [
        { key: "v1", name: "Small", sku: "TEA-001" },
        { key: "v2", name: "Large", sku: null },
        { key: "v3", name: null, sku: "TEA-003" },
      ],
    }),
  );

  it("is the popover the button targets", () => {
    expect(markup).toContain('<s-popover id="catalog-sku-popover-42"');
  });

  it("lists every variant's name and SKU", () => {
    expect(markup).toContain("Small");
    expect(markup).toContain("TEA-001");
    expect(markup).toContain("Large");
    expect(markup).toContain("TEA-003");
  });

  it("says No SKU and Unnamed instead of dropping a row", () => {
    expect(markup).toContain("No SKU");
    expect(markup).toContain("Unnamed");
  });
});
