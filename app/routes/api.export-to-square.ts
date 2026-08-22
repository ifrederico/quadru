import type { ActionFunctionArgs } from "react-router";

import {
  buildAdminExportPreview,
  exportAdminProductToSquare,
} from "../.server/square/admin-export";
import { apiBillingDecision } from "../.server/shopify/api-billing-gate";
import { shopifyAppPricingPlansUrl } from "../.server/shopify/app-pricing";
import { SquareCatalogWritePermissionError } from "../.server/square/catalog-mutations";
import { authenticateBeforeBilling } from "../shopify.server";

interface ExportRequestBody {
  operation?: unknown;
  productId?: unknown;
  categoryId?: unknown;
  taxId?: unknown;
  uploadImage?: unknown;
}

const PRODUCT_GID = /^gid:\/\/shopify\/Product\/[1-9]\d*$/;

async function responseErrorMessage(response: Response): Promise<string> {
  const message = await response.text();
  return message || "The export could not be completed.";
}

/** Where a merchant without a contract has to go. Derived rather than hardcoded
 *  so the extension links at the same page the embedded redirect uses; a shop
 *  domain Shopify would not accept is not worth failing an export over, so an
 *  unbuildable URL is simply omitted. */
function plansUrlOrNull(shop: string): string | null {
  try {
    return shopifyAppPricingPlansUrl(
      shop,
      // eslint-disable-next-line no-undef
      process.env.SHOPIFY_APP_HANDLE || "quadru",
    );
  } catch {
    return null;
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  // Authenticated WITHOUT the billing gate on purpose. The gated authenticator
  // refuses an unpaid shop by throwing a redirect (a bodyless 401 for a
  // session-token request), which is thrown from inside the authenticator and
  // therefore never passes through the cors() wrapper below — the admin action
  // extension reads that as "Could not reach Quadru", a network error, for what
  // is a billing state. The explicit check below refuses in JSON instead, and
  // names the page that fixes it.
  const { admin, session, cors } = await authenticateBeforeBilling(request);

  const billingDecision = await apiBillingDecision({
    shop: session.shop,
    adminGraphql: admin.graphql,
  });

  if (billingDecision === "denied") {
    return cors(
      Response.json(
        {
          ok: false,
          status: "unavailable",
          reason: "subscription_required",
          error:
            "Quadru needs an active plan before it can export items to Square.",
          planUrl: plansUrlOrNull(session.shop),
        },
        { status: 403 },
      ),
    );
  }

  if (billingDecision === "unverified") {
    // Served anyway: only a confirmed lapsed contract blocks the export. A
    // verification outage or timeout is Shopify's problem, not the merchant's,
    // and the bounded check above keeps warming the cache for the next call.
    console.warn(
      JSON.stringify({
        event: "export_subscription_unverified",
        shop: session.shop,
      }),
    );
  }

  let body: ExportRequestBody;
  try {
    body = (await request.json()) as ExportRequestBody;
  } catch {
    return cors(
      Response.json(
        { ok: false, error: "Send a valid JSON request." },
        { status: 400 },
      ),
    );
  }

  const productId =
    typeof body.productId === "string" ? body.productId.trim() : "";
  if (!PRODUCT_GID.test(productId)) {
    return cors(
      Response.json(
        { ok: false, error: "Choose a valid Shopify product." },
        { status: 400 },
      ),
    );
  }

  try {
    if (body.operation === "preview") {
      const result = await buildAdminExportPreview(
        admin,
        session.shop,
        productId,
      );
      return cors(Response.json({ ok: true, ...result }));
    }

    if (body.operation === "export") {
      const categoryId =
        typeof body.categoryId === "string" ? body.categoryId.trim() : "";
      const taxId = typeof body.taxId === "string" ? body.taxId.trim() : "";
      const result = await exportAdminProductToSquare(
        admin,
        session.shop,
        productId,
        {
          categoryId,
          taxId,
          uploadImage: body.uploadImage !== false,
        },
      );
      return cors(Response.json({ ok: true, exported: result }));
    }

    return cors(
      Response.json(
        { ok: false, error: "Choose a valid export operation." },
        { status: 400 },
      ),
    );
  } catch (error) {
    if (error instanceof SquareCatalogWritePermissionError) {
      return cors(
        Response.json(
          {
            ok: false,
            code: "square_write_permission_required",
            error: "Reconnect Square before exporting catalog items.",
          },
          { status: 403 },
        ),
      );
    }

    if (error instanceof Response) {
      return cors(
        Response.json(
          { ok: false, error: await responseErrorMessage(error) },
          { status: error.status || 500 },
        ),
      );
    }

    console.error(`Failed Admin export for product ${productId}`, error);
    return cors(
      Response.json(
        {
          ok: false,
          error: "Could not export this product to Square. Try again.",
        },
        { status: 500 },
      ),
    );
  }
};
