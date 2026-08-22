import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

import { getComparisonContext } from "../.server/catalog-compare";
import {
  getSidekickCatalogOverview,
  getSidekickSkuLookup,
  getSidekickSkuRecommendation,
  normalizeSidekickSku,
  queueSidekickShopifyIndexRebuild,
  refreshSidekickSquareIndexInBackground,
  SIDEKICK_DEADLINE_MS,
  SIDEKICK_RESPONSE_BYTE_LIMIT,
  SIDEKICK_RESPONSE_TOKEN_LIMIT,
  temporarilyUnavailable,
  withinSidekickDeadline,
} from "../.server/sidekick-read-model";
import {
  apiBillingDecision,
  cachedApiBillingDecision,
} from "../.server/shopify/api-billing-gate";
import { sidekickResultNeedsRepair } from "../lib/sidekick-repair";
import { estimateTokens } from "../lib/token-budget";
import { authenticateBeforeBilling } from "../shopify.server";

/** Sidekick's app-data endpoint is a read-model client. No branch waits for
 * Shopify, Square, or Qwen: cold/stale data returns a structured status under
 * the deadline while a detached refresh repairs the snapshot for a retry.
 *
 * That contract is why billing is checked HERE rather than by authenticating
 * through the redirecting `authenticate.admin`. The gate's live lookup costs an
 * Admin GraphQL round trip plus a Partner API call — seven times this endpoint's
 * entire 650 ms budget — and, for a session-token request, refuses with a
 * redirect thrown past the route's cors() wrapper. The cache-only decision below
 * costs nothing and refuses in JSON; the embedded routes stay the enforcing
 * gate (see app/.server/shopify/api-billing-gate.ts). */

/** Shaped like the other structured statuses this endpoint returns, so Sidekick
 *  renders a sentence rather than a failed tool call. */
function subscriptionRequired() {
  return {
    status: "unavailable" as const,
    reason: "access_unavailable" as const,
    error:
      "Quadru's Sidekick tools are not available for this shop. Open Quadru " +
      "in your Shopify admin to review access.",
  };
}

type ToolBody = {
  tool?: string;
  sku?: unknown;
  productName?: unknown;
  productType?: unknown;
  variantName?: unknown;
};

/**
 * The backstop. Two independently derived guards, both of which a response has
 * to pass: bytes, because a huge payload is a problem whatever it is made of,
 * and tokens, because tokens are what Shopify's 4,000 limit counts.
 *
 * The token clause is the one that fires. estimateTokens is the UTF-8 byte
 * length, so tokens ≤ bytes always and 3,600 < 8,000 — an ASCII payload trips
 * the token gate at 3,600 bytes, long before the byte ceiling. The byte clause
 * stays as the differently-derived second opinion; it is not dead, it is the
 * clause that would still hold if the token limit were ever re-derived upward.
 *
 * The producers already bound themselves, so a trip here means one of them is
 * wrong. That used to happen silently; it now says so, because a degraded tool
 * that nobody can see degrading is indistinguishable from a working one.
 */
function responseWithinBudget<T>(tool: string, result: T) {
  try {
    const serialized = JSON.stringify(result);
    const bytes = Buffer.byteLength(serialized, "utf8");
    const tokens = estimateTokens(serialized);
    if (
      bytes <= SIDEKICK_RESPONSE_BYTE_LIMIT &&
      tokens < SIDEKICK_RESPONSE_TOKEN_LIMIT
    ) {
      return result;
    }
    console.warn(
      JSON.stringify({
        event: "sidekick_response_over_budget",
        tool,
        response_bytes: bytes,
        estimated_tokens: tokens,
        byte_limit: SIDEKICK_RESPONSE_BYTE_LIMIT,
        token_limit: SIDEKICK_RESPONSE_TOKEN_LIMIT,
      }),
    );
  } catch {
    // Return the same small typed fallback used for backend failures.
  }
  return temporarilyUnavailable(
    `${tool} response exceeded the safe response budget`,
  );
}

function remainingDeadline(receivedAt: number): number {
  return Math.max(1, SIDEKICK_DEADLINE_MS - (Date.now() - receivedAt));
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { cors } = await authenticateBeforeBilling(request);
  return cors(
    Response.json({ error: "Use POST with a tool body." }, { status: 405 }),
  );
};

function logToolResult(
  shop: string,
  tool: string,
  startedAt: number,
  result: unknown,
): void {
  let bytes = 0;
  // Logged next to the byte count because they are different quantities and
  // only one of them is the limit that can actually reject a response.
  let tokens = 0;
  let status = "unknown";
  try {
    const serialized = JSON.stringify(result);
    bytes = Buffer.byteLength(serialized, "utf8");
    tokens = estimateTokens(serialized);
    if (result && typeof result === "object" && "status" in result) {
      status = String((result as { status?: unknown }).status ?? status);
    }
  } catch {
    // Response.json will surface an impossible serialization failure; logging
    // must never be what takes the tool down.
  }
  console.info(
    JSON.stringify({
      event: "sidekick_tool",
      shop,
      tool,
      status,
      duration_ms: Date.now() - startedAt,
      response_bytes: bytes,
      estimated_tokens: tokens,
    }),
  );
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const receivedAt = Date.now();
  console.info(JSON.stringify({ event: "sidekick_request_received" }));
  const { admin, session, cors } = await authenticateBeforeBilling(request);
  const shop = session.shop;
  const startedAt = receivedAt;
  console.info(
    JSON.stringify({
      event: "sidekick_request_authenticated",
      shop,
      auth_duration_ms: Date.now() - receivedAt,
    }),
  );

  // Before the body is even read: which tool was asked for does not change the
  // answer, and a shop with a confirmed lapsed contract should spend no paid
  // work. An UNVERIFIED entitlement (restart, expired cache, Shopify outage) is
  // deliberately served: blocking a paying merchant over a verification blip
  // costs more than the paid work an unpaid shop could sneak in during one.
  const billingDecision = cachedApiBillingDecision(shop);
  if (billingDecision === "denied") {
    const result = subscriptionRequired();
    console.info(
      JSON.stringify({ event: "sidekick_subscription_required", shop }),
    );
    return cors(Response.json(result));
  }
  if (billingDecision === "unverified") {
    // Warm the entitlement cache without putting Shopify I/O inside Sidekick's
    // 650 ms response budget, so the next request gets a definitive answer.
    void apiBillingDecision({
      shop,
      adminGraphql: admin.graphql,
    }).catch((error) => {
      console.error(
        `Detached Sidekick billing verification failed for ${shop}`,
        error,
      );
    });
    console.info(
      JSON.stringify({ event: "sidekick_subscription_unverified", shop }),
    );
  }

  let body: ToolBody;
  try {
    body = (await request.json()) as ToolBody;
  } catch {
    return cors(
      Response.json({ error: "Expected a JSON body." }, { status: 400 }),
    );
  }

  if (body.tool === "catalog_overview") {
    const rawResult = await withinSidekickDeadline(
      () => getSidekickCatalogOverview(shop),
      temporarilyUnavailable("catalog overview"),
      remainingDeadline(receivedAt),
    );
    if (
      billingDecision === "allowed" &&
      sidekickResultNeedsRepair(rawResult)
    ) {
      // Detached: this may sweep Shopify and calculate comparisons, but the
      // current Sidekick response never waits for it.
      void getComparisonContext(admin, shop).catch((error) => {
        console.error(`Sidekick overview refresh failed for ${shop}`, error);
      });
    }
    const result = responseWithinBudget(body.tool, rawResult);
    logToolResult(shop, body.tool, startedAt, result);
    return cors(Response.json(result));
  }

  if (body.tool === "lookup_sku") {
    const sku = String(body.sku ?? "").trim();
    if (!normalizeSidekickSku(sku)) {
      return cors(
        Response.json({ error: "Provide a sku to look up." }, { status: 400 }),
      );
    }
    const rawResult = await withinSidekickDeadline(
      () => getSidekickSkuLookup(shop, sku),
      temporarilyUnavailable("SKU lookup"),
      remainingDeadline(receivedAt),
    );
    if (sidekickResultNeedsRepair(rawResult)) {
      // Shopify's half is repaired by the durable rebuild job, not by a crawl
      // started here (P2-8.3). Square's half only re-reads the local cache, so
      // it costs no provider budget and stays in-process.
      if (billingDecision === "allowed") {
        void queueSidekickShopifyIndexRebuild(shop);
      }
      refreshSidekickSquareIndexInBackground(shop);
    }
    const result = responseWithinBudget(body.tool, rawResult);
    logToolResult(shop, body.tool, startedAt, result);
    return cors(Response.json(result));
  }

  if (body.tool === "get_sku_recommendation") {
    const productName = String(body.productName ?? "").trim();
    const productType = String(body.productType ?? "").trim() || null;
    const variantName = String(body.variantName ?? "").trim() || null;
    if (!productName) {
      return cors(
        Response.json({ error: "Provide a product name." }, { status: 400 }),
      );
    }
    if (
      productName.length > 200 ||
      (productType?.length ?? 0) > 255 ||
      (variantName?.length ?? 0) > 200
    ) {
      return cors(
        Response.json(
          { error: "One of the recommendation fields is too long." },
          { status: 400 },
        ),
      );
    }
    const rawResult = await withinSidekickDeadline(
      () =>
        getSidekickSkuRecommendation(shop, {
          productName,
          productType,
          variantName,
        }),
      temporarilyUnavailable("SKU recommendation"),
      remainingDeadline(receivedAt),
    );
    if (sidekickResultNeedsRepair(rawResult)) {
      if (billingDecision === "allowed") {
        void queueSidekickShopifyIndexRebuild(shop);
      }
      refreshSidekickSquareIndexInBackground(shop);
    }
    const result = responseWithinBudget(body.tool, rawResult);
    logToolResult(shop, body.tool, startedAt, result);
    return cors(Response.json(result));
  }

  return cors(
    Response.json(
      { error: `Unknown tool "${String(body.tool ?? "")}".` },
      { status: 400 },
    ),
  );
};
