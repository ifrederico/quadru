import { describe, expect, it } from "vitest";

import { knownLocationValue } from "../app/lib/location-choice";

const SHOPIFY_LOCATIONS = [
  { value: "gid://shopify/Location/1", label: "Warehouse" },
  { value: "gid://shopify/Location/2", label: "Shop floor" },
];

const SQUARE_LOCATIONS = [
  { value: "LBNSNWEE6FW4M", label: "Quadru" },
  { value: "LS1QWMCJXH31P", label: "Navy Yard" },
];

describe("knownLocationValue", () => {
  it("keeps an id the store actually has", () => {
    expect(
      knownLocationValue(SHOPIFY_LOCATIONS, "gid://shopify/Location/2"),
    ).toBe("gid://shopify/Location/2");
    expect(knownLocationValue(SQUARE_LOCATIONS, "LS1QWMCJXH31P")).toBe(
      "LS1QWMCJXH31P",
    );
  });

  it("empties the placeholder however the select reports it", () => {
    // value="" is what the placeholder option carries...
    expect(knownLocationValue(SQUARE_LOCATIONS, "")).toBe("");
    // ...but a select is free to hand back the LABEL instead, and that string
    // is truthy. This is the reported bug: choose both locations, set one back
    // to "Select location", and Link stayed enabled because the draft still
    // looked filled. The server then rejected "Select location" as an unknown
    // Square location, which read as a crash rather than an empty field.
    expect(knownLocationValue(SQUARE_LOCATIONS, "Select location")).toBe("");
    expect(knownLocationValue(SHOPIFY_LOCATIONS, "Select location")).toBe("");
  });

  it("empties a location that has left the account", () => {
    // Linked once, then deleted in Square, or a stale tab holding an option
    // list this store no longer has. Both must re-open the choice rather than
    // submit an id reconciliation would trust.
    expect(knownLocationValue(SQUARE_LOCATIONS, "LGONE00000000")).toBe("");
  });

  it("empties everything when the store has no locations at all", () => {
    expect(knownLocationValue([], "LBNSNWEE6FW4M")).toBe("");
    expect(knownLocationValue([], "")).toBe("");
  });

  it("matches on the id, never on the label", () => {
    // A Square location NAMED after a Shopify gid must not satisfy the Shopify
    // side, and vice versa: the value is the only thing that identifies it.
    expect(knownLocationValue(SQUARE_LOCATIONS, "Quadru")).toBe("");
    expect(knownLocationValue(SHOPIFY_LOCATIONS, "Warehouse")).toBe("");
  });
});
