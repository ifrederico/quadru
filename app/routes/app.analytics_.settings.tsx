// The Analytics settings page: what gets COMBINED in reports and what
// stays apart. First (and so far only) control: Combine categories — a
// Shopify product Type joined to the Square category that sells the same
// goods shows as ONE bar in Net sales by category on /app/analytics
// instead of two. Future combine controls belong here as new sections.
// Moved out of the Analytics page when the category breakdown shipped —
// editing this is setup work, not daily reading.

import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { FooterHelp } from "../components/FooterHelp";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const [links, categories, typeRows] = await Promise.all([
    prisma.analyticsCategoryLink.findMany({
      where: { shop },
      orderBy: { shopifyProductType: "asc" },
    }),
    prisma.squareCategory.findMany({
      where: { shop },
      orderBy: { name: "asc" },
      select: { squareCategoryId: true, name: true },
    }),
    prisma.sidekickSkuEntry.groupBy({
      by: ["category"],
      where: { shop, source: "SHOPIFY", category: { not: null } },
      orderBy: { category: "asc" },
    }),
  ]);

  return {
    types: typeRows
      .map((row) => row.category)
      .filter((category): category is string => Boolean(category)),
    categories: categories.map((category) => ({
      value: category.squareCategoryId,
      label: category.name,
    })),
    links: links.map((link) => ({
      shopifyProductType: link.shopifyProductType,
      squareCategoryId: link.squareCategoryId,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  // Every rejection below is merchant input: it RETURNS a message the row
  // renders in place, never a thrown Response (the location-link lesson —
  // a thrown 400 replaces the whole embedded app with an error boundary).
  if (intent === "link-type") {
    const shopifyProductType = String(
      formData.get("shopifyProductType") ?? "",
    ).trim();
    const squareCategoryId = String(
      formData.get("squareCategoryId") ?? "",
    ).trim();
    if (!shopifyProductType || !squareCategoryId) {
      return {
        typeLinkError:
          "Choose one Shopify type and one Square category before combining.",
      };
    }
    const category = await prisma.squareCategory.findUnique({
      where: { shop_squareCategoryId: { shop, squareCategoryId } },
      select: { squareCategoryId: true },
    });
    if (!category) {
      return {
        typeLinkError:
          "That Square category is no longer on this Square account. Reload this page and choose again.",
      };
    }
    await prisma.analyticsCategoryLink.upsert({
      where: { shop_shopifyProductType: { shop, shopifyProductType } },
      create: { shop, shopifyProductType, squareCategoryId },
      update: { squareCategoryId },
    });
    return { linked: { shopifyProductType, squareCategoryId } };
  }

  if (intent === "unlink-type") {
    const shopifyProductType = String(
      formData.get("shopifyProductType") ?? "",
    ).trim();
    if (!shopifyProductType) {
      return { typeLinkError: "Nothing to separate." };
    }
    await prisma.analyticsCategoryLink.deleteMany({
      where: { shop, shopifyProductType },
    });
    return { unlinked: { shopifyProductType } };
  }

  return { typeLinkError: "Unknown action." };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

type LoaderData = Awaited<ReturnType<typeof loader>>;
type ActionData =
  | { typeLinkError: string }
  | { linked: { shopifyProductType: string; squareCategoryId: string } }
  | { unlinked: { shopifyProductType: string } };

export default function AnalyticsGroups() {
  const data = useLoaderData<LoaderData>();
  const shopifyBridge = useAppBridge();

  // --- Type ↔ category linking (settings pair-row pattern) --------------
  const linkFetcher = useFetcher<ActionData>();
  const linkBusy = linkFetcher.state !== "idle";
  const typeLinkError =
    linkFetcher.data && "typeLinkError" in linkFetcher.data
      ? linkFetcher.data.typeLinkError
      : null;
  const [typeDraft, setTypeDraft] = useState("");
  const [categoryDraft, setCategoryDraft] = useState("");
  const lastLinkIntentRef = useRef<"link" | "unlink" | null>(null);
  useEffect(() => {
    if (
      linkFetcher.state === "idle" &&
      linkFetcher.data &&
      lastLinkIntentRef.current
    ) {
      // Only a saved link confirms; a rejection answers in the row's banner
      // (and toasting success over it would say the opposite of what happened).
      if (!("typeLinkError" in linkFetcher.data)) {
        shopifyBridge.toast.show(
          lastLinkIntentRef.current === "link"
            ? "Categories combined"
            : "Categories separated",
        );
        if (lastLinkIntentRef.current === "link") {
          setTypeDraft("");
          setCategoryDraft("");
        }
      }
      lastLinkIntentRef.current = null;
    }
  }, [linkFetcher.state, linkFetcher.data, shopifyBridge]);

  const linkedTypes = new Set(
    data.links.map((link) => link.shopifyProductType),
  );
  const unlinkedTypes = data.types.filter((type) => !linkedTypes.has(type));
  const categoryLabel = (id: string) =>
    data.categories.find((category) => category.value === id)?.label ?? id;

  // Membership, not truthiness (the location-select lesson): only a value
  // present in the option list counts as chosen.
  const typeChosen = unlinkedTypes.includes(typeDraft);
  const categoryChosen = data.categories.some(
    (category) => category.value === categoryDraft,
  );
  const connectDisabled = linkBusy || !typeChosen || !categoryChosen;

  return (
    <s-page heading="Analytics settings">
      <s-link slot="breadcrumb-actions" href="/app/analytics">
        Analytics
      </s-link>

      <s-section heading="Combine categories">
        <s-paragraph color="subdued">
          Combine a Shopify product type with the Square category that sells the
          same goods. A combined pair shows as one bar in Net sales by category
          on Analytics; kept separate, each shows as its own bar. Totals include
          every sale either way.
        </s-paragraph>
        <s-box
          border="base"
          borderRadius="base"
          padding="base"
          background="subdued"
        >
          <s-stack gap="small-200">
            {data.links.map((link) => (
              <s-grid
                key={link.shopifyProductType}
                gridTemplateColumns="1fr auto"
                alignItems="center"
                gap="base"
              >
                <s-text>
                  {link.shopifyProductType}
                  {"  →  "}
                  {categoryLabel(link.squareCategoryId)}
                </s-text>
                <s-button
                  variant="tertiary"
                  tone="critical"
                  disabled={linkBusy}
                  onClick={() => {
                    lastLinkIntentRef.current = "unlink";
                    linkFetcher.submit(
                      {
                        intent: "unlink-type",
                        shopifyProductType: link.shopifyProductType,
                      },
                      { method: "post" },
                    );
                  }}
                >
                  Separate
                </s-button>
              </s-grid>
            ))}
            {data.links.length > 0 && <s-divider />}
            <s-grid
              gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
              gap="base"
              alignItems="end"
            >
              <s-select
                label="Shopify type"
                value={typeChosen ? typeDraft : ""}
                onChange={(event) =>
                  setTypeDraft((event.target as HTMLSelectElement).value)
                }
              >
                <s-option value="">Select type</s-option>
                {unlinkedTypes.map((type) => (
                  <s-option key={type} value={type}>
                    {type}
                  </s-option>
                ))}
              </s-select>
              <s-select
                label="Square category"
                value={categoryChosen ? categoryDraft : ""}
                onChange={(event) =>
                  setCategoryDraft((event.target as HTMLSelectElement).value)
                }
              >
                <s-option value="">Select category</s-option>
                {data.categories.map((category) => (
                  <s-option key={category.value} value={category.value}>
                    {category.label}
                  </s-option>
                ))}
              </s-select>
            </s-grid>
            <s-box>
              <s-button
                variant="primary"
                disabled={connectDisabled}
                onClick={() => {
                  lastLinkIntentRef.current = "link";
                  linkFetcher.submit(
                    {
                      intent: "link-type",
                      shopifyProductType: typeDraft,
                      squareCategoryId: categoryDraft,
                    },
                    { method: "post" },
                  );
                }}
              >
                Combine
              </s-button>
            </s-box>
            {!linkBusy && typeLinkError && (
              <s-banner tone="critical">
                <s-paragraph>{typeLinkError}</s-paragraph>
              </s-banner>
            )}
          </s-stack>
        </s-box>
      </s-section>

      <FooterHelp />
    </s-page>
  );
}
