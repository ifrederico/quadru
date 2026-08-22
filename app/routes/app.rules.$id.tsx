import { useEffect } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  redirect,
  useFetcher,
  useLoaderData,
  useRouteError,
  useSearchParams,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  clearComparisonContextCache,
  getComparisonContext,
} from "../.server/catalog-compare";
import {
  deletePlatformRules,
  getPlatformRule,
  updatePlatformRule,
} from "../.server/platform-rules";
import {
  buildRuleImpactCandidates,
  filterRuleImpactCandidates,
  RULE_IMPACT_PAGE_SIZE,
  ruleImpactSkuLabel,
} from "../.server/rule-impact";
import { getShopifyProductsByIds } from "../.server/shopify-products";
import { SWEEP_VARIANT_CEILING } from "../lib/catalog-limits";
import { DebouncedSearchField } from "../components/DebouncedSearchField";
import { PolarisPaginatedTable } from "../components/PolarisPaginatedTable";
import { RulePageForm } from "../components/RuleForm";
import { Thumbnail } from "../components/Thumbnail";
import { parseRuleForm } from "../lib/rules";
import { authenticate } from "../shopify.server";

function pageFrom(searchParams: URLSearchParams): number {
  const parsed = Number(searchParams.get("p"));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const rule = params.id
    ? await getPlatformRule(session.shop, params.id)
    : null;
  if (!rule) {
    throw new Response("Rule not found", { status: 404 });
  }
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim();
  const requestedPage = pageFrom(url.searchParams);

  let impact:
    | {
        unavailable: false;
        rows: Array<{
          key: string;
          title: string;
          href: string;
          imageUrl: string | null;
          skuLabel: string | null;
          inShopify: boolean;
          inSquare: boolean;
          opensShopify: boolean;
        }>;
        query: string;
        totalProducts: number;
        filteredTotal: number;
        currentPage: number;
        totalPages: number;
        sweepPartial: boolean;
      }
    | { unavailable: true; query: string };

  try {
    const context = await getComparisonContext(admin, session.shop);
    const candidates = buildRuleImpactCandidates(context, rule);
    const filtered = filterRuleImpactCandidates(candidates, query);
    const totalPages = Math.max(
      1,
      Math.ceil(filtered.length / RULE_IMPACT_PAGE_SIZE),
    );
    const currentPage = Math.min(requestedPage, totalPages);
    const start = (currentPage - 1) * RULE_IMPACT_PAGE_SIZE;
    const pageCandidates = filtered.slice(start, start + RULE_IMPACT_PAGE_SIZE);
    const shopifyIds = pageCandidates.flatMap((candidate) =>
      candidate.shopifyProductId ? [candidate.shopifyProductId] : [],
    );
    const shopifyProducts = await getShopifyProductsByIds(admin, shopifyIds);
    const productById = new Map(
      shopifyProducts.map((product) => [product.id, product]),
    );
    const storeHandle = session.shop.replace(/\.myshopify\.com$/i, "");
    const adminProductsUrl = `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/products`;

    impact = {
      unavailable: false,
      rows: pageCandidates.map((candidate) => {
        const product = candidate.shopifyProductId
          ? productById.get(candidate.shopifyProductId)
          : null;
        const fallbackLegacyId = candidate.shopifyProductId?.split("/").at(-1);
        return {
          key: candidate.key,
          title: product?.title ?? candidate.title,
          href: candidate.shopifyProductId
            ? `${adminProductsUrl}/${product?.legacyResourceId ?? fallbackLegacyId}`
            : `/app/square/items/${encodeURIComponent(candidate.squareItemId ?? "")}`,
          imageUrl: product?.imageUrl ?? candidate.imageUrl,
          skuLabel: ruleImpactSkuLabel(candidate.skus),
          inShopify: candidate.inShopify,
          inSquare: candidate.inSquare,
          opensShopify: candidate.shopifyProductId !== null,
        };
      }),
      query,
      totalProducts: candidates.length,
      filteredTotal: filtered.length,
      currentPage,
      totalPages,
      sweepPartial: context.stats.sweepPartial,
    };
  } catch (error) {
    console.error(
      `Rule impact products unavailable for shop ${session.shop}`,
      error,
    );
    impact = { unavailable: true, query };
  }

  return {
    rule: {
      id: rule.id,
      platform: rule.platform,
      conditions: rule.conditions,
      notes: rule.notes ?? "",
    },
    impact,
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  if (!params.id) {
    throw new Response("Missing rule id", { status: 400 });
  }
  const formData = await request.formData();
  if (formData.get("intent") === "delete") {
    await deletePlatformRules(session.shop, [params.id]);
    clearComparisonContextCache(session.shop);
    return redirect("/app/rules?deleted=1");
  }

  const parsed = parseRuleForm(formData);
  if (!parsed.ok) {
    return { error: parsed.error };
  }

  await updatePlatformRule(session.shop, params.id, {
    platform: parsed.platform,
    conditions: parsed.conditions,
    notes: parsed.notes,
  });
  clearComparisonContextCache(session.shop);
  return { ok: true as const };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export default function EditRule() {
  const { rule, impact } = useLoaderData<typeof loader>();
  const saveFetcher = useFetcher<typeof action>();
  const deleteFetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const [searchParams, setSearchParams] = useSearchParams();

  const saving = saveFetcher.state !== "idle";
  const deleting = deleteFetcher.state !== "idle";
  const error =
    saveFetcher.data && "error" in saveFetcher.data
      ? (saveFetcher.data.error ?? null)
      : null;

  // Arriving from New rule: confirm the save that just happened there.
  useEffect(() => {
    if (searchParams.get("saved") !== "1") return;
    shopify.toast.show("Rule created and active");
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("saved");
        return next;
      },
      { replace: true },
    );
  }, [searchParams, setSearchParams, shopify]);

  useEffect(() => {
    if (saveFetcher.data && "ok" in saveFetcher.data) {
      shopify.toast.show("Rule saved");
    }
  }, [saveFetcher.data, shopify]);

  const updateSearch = (value: string) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        const trimmed = value.trim();
        if (trimmed) next.set("q", trimmed);
        else next.delete("q");
        next.delete("p");
        return next;
      },
      { replace: true },
    );
  };

  const goToPage = (page: number) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (page <= 1) next.delete("p");
        else next.set("p", String(page));
        return next;
      },
      { replace: true },
    );
  };

  const impactTable = impact.unavailable ? (
    <s-section>
      <s-banner tone="info">
        <s-paragraph>
          Impacted products couldn&rsquo;t be loaded right now. You can still
          edit and save this rule.
        </s-paragraph>
      </s-banner>
    </s-section>
  ) : (
    <s-section
      padding="none"
      accessibilityLabel="Products impacted by this rule"
    >
      {impact.sweepPartial && (
        <s-box padding="base">
          <s-paragraph color="subdued">
            This store is large, so results cover the first{" "}
            {SWEEP_VARIANT_CEILING.toLocaleString("en-US")} Shopify variants.
          </s-paragraph>
        </s-box>
      )}

      {impact.totalProducts === 0 ? (
        <s-stack
          direction="block"
          gap="small-200"
          alignItems="center"
          paddingBlock="large-400"
          paddingInline="base"
        >
          <s-heading>No impacted products</s-heading>
          <s-paragraph color="subdued">
            No products match this rule yet.
          </s-paragraph>
        </s-stack>
      ) : impact.filteredTotal === 0 ? (
        <>
          <s-box padding="small-200">
            <DebouncedSearchField
              label="Search impacted products"
              placeholder="Search by product title or SKU"
              initialValue={impact.query}
              onCommit={updateSearch}
            />
          </s-box>
          <s-stack
            direction="block"
            gap="small-200"
            alignItems="center"
            paddingBlock="large-400"
            paddingInline="base"
          >
            <s-heading>No search results</s-heading>
            <s-paragraph color="subdued">
              Try a different product title or SKU.
            </s-paragraph>
          </s-stack>
        </>
      ) : (
        <PolarisPaginatedTable
          hasPreviousPage={impact.currentPage > 1}
          hasNextPage={impact.currentPage < impact.totalPages}
          onPreviousPage={() => goToPage(impact.currentPage - 1)}
          onNextPage={() => goToPage(impact.currentPage + 1)}
        >
          <s-grid
            slot="filters"
            gap="small-200"
            gridTemplateColumns="minmax(0, 1fr) auto"
            alignItems="center"
          >
            <DebouncedSearchField
              label="Search impacted products"
              placeholder="Search by product title or SKU"
              initialValue={impact.query}
              onCommit={updateSearch}
            />
            {impact.totalPages > 1 && (
              <s-text color="subdued">
                Page {impact.currentPage} of {impact.totalPages}
              </s-text>
            )}
          </s-grid>

          <s-table-header-row>
            <s-table-header listSlot="primary">Product</s-table-header>
            <s-table-header listSlot="secondary">SKU</s-table-header>
            <s-table-header listSlot="inline">Channel</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {impact.rows.map((product) => (
              <s-table-row key={product.key}>
                <s-table-cell>
                  <s-stack direction="inline" gap="small" alignItems="center">
                    <Thumbnail
                      imageUrl={product.imageUrl}
                      name={product.title}
                    />
                    <s-link
                      href={product.href}
                      {...(product.opensShopify ? { target: "_top" } : {})}
                    >
                      {product.title}
                    </s-link>
                  </s-stack>
                </s-table-cell>
                <s-table-cell>
                  {product.skuLabel ?? <s-text color="subdued">No SKU</s-text>}
                </s-table-cell>
                <s-table-cell>
                  <s-stack direction="inline" gap="small-200">
                    {product.inShopify && (
                      <s-badge tone="info">Shopify</s-badge>
                    )}
                    {product.inSquare && (
                      <s-badge tone="neutral">Square</s-badge>
                    )}
                  </s-stack>
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </PolarisPaginatedTable>
      )}
    </s-section>
  );

  return (
    <RulePageForm
      key={rule.id}
      heading="Edit rule"
      initial={{
        platform: rule.platform,
        conditions: rule.conditions,
        notes: rule.notes,
      }}
      busy={saving}
      // A delete redirects to the Rules list. Close the save bar so the
      // redirect can leave a dirty form.
      saveBarHidden={deleting}
      error={error}
      onSave={(values) =>
        saveFetcher.submit(
          {
            platform: values.platform,
            conditions: JSON.stringify(values.conditions),
            notes: values.notes,
          },
          { method: "post" },
        )
      }
    >
      <s-button
        slot="secondary-actions"
        variant="secondary"
        tone="critical"
        disabled={saving || deleting ? true : undefined}
        commandFor="delete-rule-modal"
        command="--show"
      >
        Delete rule
      </s-button>
      <s-modal id="delete-rule-modal" heading="Delete this rule?">
        <s-paragraph>
          This permanently deletes the rule. Products in Shopify and Square
          won&rsquo;t be changed.
        </s-paragraph>
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          disabled={saving ? true : undefined}
          loading={deleting ? true : undefined}
          onClick={() =>
            deleteFetcher.submit({ intent: "delete" }, { method: "post" })
          }
        >
          Delete rule
        </s-button>
        <s-button
          slot="secondary-actions"
          disabled={deleting ? true : undefined}
          commandFor="delete-rule-modal"
          command="--hide"
        >
          Cancel
        </s-button>
      </s-modal>
      {impactTable}
    </RulePageForm>
  );
}
