// The disclosure tests. /privacy is a compliance artifact, not marketing copy:
// Shopify expects it to identify the API-derived data the app keeps, the
// automated logs it produces, what they are used for, and how long they are
// held. It had drifted badly — it claimed "No Shopify product data" and that
// Shopify products were "never written to Quadru's database" while
// ShopifyCatalogSnapshot persisted every variant's title, SKU, price, and
// inventory, the Sidekick index held per-SKU product detail, and WebhookInbox
// held raw provider payloads verbatim.
//
// Drift is the failure mode, so these tests hold the page to the canonical
// definition (app/lib/data-practices.ts) rather than to a snapshot of its
// wording: the retired claims can never come back, every category in the
// definition has to actually reach the rendered page, and the retention period
// the page prints has to be the one the sweep prunes by.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { RETENTION_WINDOW_DAYS } from "../app/.server/retention";
import {
  DETAILED_RECORD_RETENTION_DAYS,
  NOT_STORED_CATEGORIES,
  STORED_DATA_CATEGORIES,
} from "../app/lib/data-practices";
import Privacy from "../app/routes/privacy";

/** The page rendered to HTML, with entities decoded and whitespace collapsed so
 *  assertions can be written as the sentences a merchant reads rather than as
 *  the markup React emits. */
function renderPrivacy(): string {
  const html = renderToStaticMarkup(
    createElement(StaticRouter, { location: "/privacy" }, createElement(Privacy)),
  );
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&rsquo;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

// -----------------------------------------------------------------------
// The claims that must never return
// -----------------------------------------------------------------------

/** Each retired claim, as a matcher against the page's decoded text. Written as
 *  the load-bearing fragment rather than the full sentence, so a reworded
 *  revival ("we store no Shopify product data") is caught too. */
const RETIRED_CLAIMS: { name: string; pattern: RegExp }[] = [
  {
    name: "no Shopify product data",
    pattern: /no shopify (product|catalog) data/i,
  },
  {
    name: "Shopify products are never written to the database",
    pattern: /never written to quadru's database/i,
  },
  {
    name: "Shopify products are only ever read live",
    pattern: /read live from shopify/i,
  },
  {
    // Analytics v1 requests read_orders and Square ORDERS_READ, and
    // writes one AnalyticsSalesLine per sold line keyed by the order's ID.
    name: "no order data is requested or stored",
    pattern: /no (payment or )?order data|no scopes for orders/i,
  },
  {
    // The compliance webhook now deletes the named orders' ledger rows
    // (app/routes/webhooks.customer_redact.ts), so "nothing to erase" is both
    // false and a claim that would justify going back to a no-op handler.
    name: "the compliance webhooks have nothing to erase",
    pattern: /nothing to erase/i,
  },
];

describe("privacy page — retired claims", () => {
  const text = renderPrivacy();

  for (const claim of RETIRED_CLAIMS) {
    it(`never claims "${claim.name}" again`, () => {
      // ShopifyCatalogSnapshot, SidekickSkuEntry and WebhookInbox all persist
      // Shopify-derived product data. If this fails, either the claim was
      // restored or those stores were removed — and only one of those is a
      // reason to change this test.
      expect(text).not.toMatch(claim.pattern);
    });
  }

  it("states plainly that Shopify catalog data is stored", () => {
    expect(text).toMatch(/cached copy of your shopify catalog/i);
  });
});

// -----------------------------------------------------------------------
// Coverage: the definition is what the page says
// -----------------------------------------------------------------------

describe("privacy page — disclosure coverage", () => {
  const text = renderPrivacy();

  it("renders every stored-data category", () => {
    for (const category of STORED_DATA_CATEGORIES) {
      expect(text, `missing category: ${category.id}`).toContain(
        category.summary,
      );
      expect(text, `missing detail for: ${category.id}`).toContain(
        category.detail,
      );
    }
  });

  it("renders every not-stored category", () => {
    for (const category of NOT_STORED_CATEGORIES) {
      expect(text, `missing category: ${category.id}`).toContain(
        category.summary,
      );
    }
  });

  it("discloses each store the P0 audit found undisclosed", () => {
    // Named individually rather than counted: this is the list the audit
    // produced, and a category silently dropped from the definition would still
    // pass the coverage test above.
    const required = [
      "shopify-catalog-snapshot",
      "sidekick-index",
      "webhook-payloads",
      "product-links",
      "inventory-operations",
      "shopify-session-fields",
      // Added by Analytics v1: AnalyticsSalesLine is order-derived data
      // obtained under read_orders / ORDERS_READ, and it was undisclosed until
      // the compliance webhook was made real.
      "analytics-sales-ledger",
      "compliance-data-requests",
      // Added by the gift card transfer feature: GiftCardTransfer is a durable
      // financial record holding an encrypted Square card number, so it is
      // exactly the kind of store the audit was looking for.
      "gift-card-transfers",
    ];
    const ids = STORED_DATA_CATEGORIES.map((c) => c.id);

    for (const id of required) {
      expect(ids, `undisclosed store: ${id}`).toContain(id);
    }
  });

  it("names the order-derived fields the sales ledger holds", () => {
    const ledger = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "analytics-sales-ledger",
    )!;

    // The columns AnalyticsSalesLine actually carries (prisma/schema.prisma).
    for (const field of [
      "order's ID",
      "quantity",
      "gross",
      "discount",
      "net",
      "tax",
      "SKU",
    ]) {
      expect(ledger.detail, `ledger detail omits ${field}`).toContain(field);
    }
    // And the limit that makes the "no customer identities" claim next to it
    // true: order IDs, not buyers.
    expect(ledger.detail).toMatch(/no buyer identity/i);
  });

  it("discloses the minimal durable data-request case", () => {
    const cases = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "compliance-data-requests",
    )!;

    for (const field of [
      "request ID",
      "requested order IDs",
      "30-day due dates",
      "OPEN or FULFILLED status",
    ]) {
      expect(cases.detail, `compliance detail omits ${field}`).toContain(field);
    }
    expect(cases.detail).toMatch(/does not copy.*customer name, email/i);
  });

  it("names what a gift card transfer row holds, and what it never holds", () => {
    const transfers = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "gift-card-transfers",
    )!;

    // The columns GiftCardTransfer actually carries (prisma/schema.prisma).
    for (const field of [
      "masked code",
      "last characters",
      "last 4 digits",
      "amount and currency",
      "status",
      "error",
    ]) {
      expect(transfers.detail, `transfer detail omits ${field}`).toContain(
        field,
      );
    }
    // The two claims the schema has to keep true. Shopify's Admin API exposes
    // only maskedCode/lastCharacters, and squareGanEncrypted is written through
    // the Square token cipher (app/.server/square/crypto.ts).
    expect(transfers.detail).toMatch(/never the full code/i);
    expect(transfers.detail).toMatch(/encrypted at rest with AES-256-GCM/i);
  });

  it("promises no 30-day deletion for the transfer audit rows", () => {
    // GiftCardTransfer is deliberately NOT a prune source in
    // app/.server/retention.ts — the row is the idempotency and audit anchor a
    // resume reads, exactly the reasoning behind
    // RETAINED_SAFETY_RECORDS_DESCRIPTION. A disclosure promising the retention
    // window here would be false the day it was written.
    const transfers = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "gift-card-transfers",
    )!;

    expect(transfers.detail).not.toContain(
      `${DETAILED_RECORD_RETENTION_DAYS} days`,
    );
    expect(transfers.detail).toMatch(/as long as the app is installed/i);
    expect(transfers.detail).toMatch(/deleted when you uninstall/i);
  });

  it("names the product detail the Shopify snapshot and SKU index hold", () => {
    const snapshot = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "shopify-catalog-snapshot",
    )!;
    // The fields SweepVariantRow actually carries (app/.server/shopify-products.ts).
    for (const field of [
      "titles",
      "SKUs",
      "prices",
      "inventory quantities",
      "product type",
      "image URLs",
    ]) {
      expect(snapshot.detail, `snapshot detail omits ${field}`).toContain(field);
    }

    const index = STORED_DATA_CATEGORIES.find((c) => c.id === "sidekick-index")!;
    // The columns SidekickSkuEntry actually carries (prisma/schema.prisma).
    for (const field of [
      "SKU",
      "name",
      "category",
      "status",
      "inventory",
      "price",
      "currency",
    ]) {
      expect(index.detail, `index detail omits ${field}`).toContain(field);
    }
  });

  it("says raw webhook payloads are stored and what they can contain", () => {
    const webhooks = STORED_DATA_CATEGORIES.find(
      (c) => c.id === "webhook-payloads",
    )!;

    expect(webhooks.detail).toMatch(/exactly as sent/i);
    expect(webhooks.detail).toMatch(/titles, SKUs, prices, and quantities/i);
  });
});

// -----------------------------------------------------------------------
// Retention: one number, not two
// -----------------------------------------------------------------------

describe("privacy page — retention period", () => {
  it("prints the same window the retention sweep prunes by", () => {
    // Not "both happen to be 30": RETENTION_WINDOW_DAYS is assigned from
    // DETAILED_RECORD_RETENTION_DAYS, so editing the policy's number moves the
    // sweep and vice versa. This asserts the wiring, not the value.
    expect(RETENTION_WINDOW_DAYS).toBe(DETAILED_RECORD_RETENTION_DAYS);
  });

  it("renders the window from the constant rather than a literal", () => {
    const text = renderPrivacy();

    expect(text).toContain(`kept for ${DETAILED_RECORD_RETENTION_DAYS} days`);
  });

  it("says the longer-lived aggregates carry no product detail", () => {
    const text = renderPrivacy();

    expect(text).toMatch(/per-day count/i);
    expect(text).toMatch(/no payload, token, or product detail/i);
  });
});

// -----------------------------------------------------------------------
// The rest of what Shopify expects the policy to cover
// -----------------------------------------------------------------------

describe("privacy page — required disclosures", () => {
  const text = renderPrivacy();

  it("describes deletion on uninstall, including the delayed shop/redact", () => {
    expect(text).toMatch(/uninstalling quadru/i);
    expect(text).toMatch(/shop\/redact/i);
  });

  it("still names the Alibaba Cloud processing", () => {
    expect(text).toMatch(/alibaba cloud model studio/i);
  });

  it("declares the webhook topics it subscribes to", () => {
    for (const topic of [
      "products/update",
      "products/delete",
      "inventory_levels/update",
    ]) {
      expect(text, `undeclared topic: ${topic}`).toContain(topic);
    }
  });
});
