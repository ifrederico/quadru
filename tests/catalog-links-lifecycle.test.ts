import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  createAutomaticProductLinks,
  lifecycleStatusForDeletedPlatform,
  linkSidesForSource,
  recordProductLink,
  type ProductLinkSource,
} from "../app/.server/catalog-links";
import type { PrismaCallArgs, PrismaMock } from "./helpers/prisma-mock";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

describe("link source/target convention", () => {
  it("puts Square on the source side only for IMPORT", () => {
    // IMPORT reads Square and creates Shopify: Square is the origin.
    expect(linkSidesForSource("IMPORT")).toEqual({
      source: "SQUARE",
      target: "SHOPIFY",
    });
  });

  it("puts Shopify on the source side for export, confirmed, and automatic links", () => {
    for (const source of [
      "EXPORT",
      "CONFIRMED",
      "AUTO",
    ] satisfies ProductLinkSource[]) {
      expect(linkSidesForSource(source)).toEqual({
        source: "SHOPIFY",
        target: "SQUARE",
      });
    }
  });
});

describe("lifecycleStatusForDeletedPlatform", () => {
  it("classifies a Square deletion by the link's source orientation", () => {
    // For an IMPORT link Square is the source; for the rest it is the target.
    expect(lifecycleStatusForDeletedPlatform("IMPORT", "SQUARE")).toBe(
      "SOURCE_DELETED",
    );
    expect(lifecycleStatusForDeletedPlatform("EXPORT", "SQUARE")).toBe(
      "TARGET_DELETED",
    );
    expect(lifecycleStatusForDeletedPlatform("CONFIRMED", "SQUARE")).toBe(
      "TARGET_DELETED",
    );
    expect(lifecycleStatusForDeletedPlatform("AUTO", "SQUARE")).toBe(
      "TARGET_DELETED",
    );
  });

  it("classifies a Shopify deletion as the mirror image", () => {
    expect(lifecycleStatusForDeletedPlatform("IMPORT", "SHOPIFY")).toBe(
      "TARGET_DELETED",
    );
    expect(lifecycleStatusForDeletedPlatform("EXPORT", "SHOPIFY")).toBe(
      "SOURCE_DELETED",
    );
    expect(lifecycleStatusForDeletedPlatform("AUTO", "SHOPIFY")).toBe(
      "SOURCE_DELETED",
    );
  });
});

describe("link creation stamps lastVerifiedAt", () => {
  it("recordProductLink verifies both grains at creation", async () => {
    await recordProductLink(SHOP, "IMPORT", "gid://p/1", "sq-item-1", [
      { shopifyVariantId: "gid://v/1", squareVariationId: "sq-var-1" },
    ]);

    const createCall = db.productLink.create.mock.calls.at(-1) as [
      PrismaCallArgs,
    ];
    const data = createCall[0].data;
    expect(data.lastVerifiedAt).toBeInstanceOf(Date);
    // status is left to the schema default (ACTIVE), so it is not sent here.
    expect(data.status).toBeUndefined();

    const variant = data.variantLinks.create[0];
    expect(variant.lastVerifiedAt).toBeInstanceOf(Date);
  });

  it("createAutomaticProductLinks marks AUTO links verified", async () => {
    const created = await createAutomaticProductLinks(SHOP, [
      {
        shopifyProductId: "gid://p/2",
        squareItemId: "sq-item-2",
        variants: [
          { shopifyVariantId: "gid://v/2", squareVariationId: "sq-var-2" },
        ],
      },
    ]);
    expect(created).toBe(1);

    const productCall = db.productLink.createManyAndReturn.mock.calls.at(
      -1,
    ) as [PrismaCallArgs];
    expect(productCall[0].data[0].source).toBe("AUTO");
    expect(productCall[0].data[0].lastVerifiedAt).toBeInstanceOf(Date);

    const variantCall = db.variantLink.createMany.mock.calls.at(-1) as [
      PrismaCallArgs,
    ];
    expect(variantCall[0].data[0].lastVerifiedAt).toBeInstanceOf(Date);
  });
});
