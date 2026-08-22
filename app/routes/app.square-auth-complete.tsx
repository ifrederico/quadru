import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

import { consumeAuthorizationState, exchangeCode } from "../.server/square/oauth";
import { getSquareConnection, persistTokens } from "../.server/square/client";
import { getMerchant } from "../.server/square/merchant";
import { embeddedDashboardUrl } from "../.server/square/oauth-navigation";
import { startDeltaRefresh } from "../.server/square/refresh";
import { wipeSquareCache } from "../.server/teardown.server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";

// Reached as an EMBEDDED app route: the public callback hands the top-level
// browser to admin.shopify.com, and the admin renders this path inside the app
// iframe with its own shop/host/id_token params. Every redirect out of here is
// therefore an in-frame, same-origin one (embeddedDashboardUrl) — redirecting
// the iframe to admin.shopify.com would hit the admin's frame protections.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  // This route is reached through Shopify Admin, not directly from Square.
  // authenticate.admin therefore recovers the CURRENT merchant's Shopify
  // session before the Square code can be exchanged. The public callback only
  // forwards the signed values into this authenticated route.
  const { session } = await authenticate.admin(request);

  // Consume the nonce only after Shopify authentication, then require the
  // current browser's shop/session/user to be the exact context that minted
  // it. A phished attacker-minted Square URL therefore cannot link the
  // victim's Square account to the attacker's shop.
  const verified = state ? await consumeAuthorizationState(state) : null;
  if (!verified) {
    throw new Response("Invalid or expired state parameter", { status: 400 });
  }
  const { shop } = verified;
  const currentUserId =
    session.onlineAccessInfo?.associated_user?.id?.toString() ?? null;
  if (
    session.shop !== verified.shop ||
    session.id !== verified.sessionId ||
    currentUserId !== verified.userId
  ) {
    throw new Response("OAuth state does not match the current Shopify session", {
      status: 403,
    });
  }

  if (error || !code) {
    return redirect(
      embeddedDashboardUrl(request, {
        square: error === "access_denied" ? "denied" : "error",
      }),
    );
  }

  const tokens = await exchangeCode(code);

  // The cached catalog is keyed by shop alone, so reconnecting this shop to a
  // *different* Square merchant would leave the previous merchant's items in
  // place and present them as the new merchant's. persistTokens is an upsert
  // that overwrites merchantId, so this comparison has to happen first.
  const previous = await getSquareConnection(shop);
  const merchantChanged =
    previous != null && previous.merchantId !== tokens.merchant_id;
  if (merchantChanged) {
    await wipeSquareCache(shop);
  }

  // A genuinely fresh start — first connect, connect after a disconnect, or
  // a different merchant — begins its trend story at zero: old baselines
  // would charge the disconnect's own side effects (dropped links) against
  // the new session. A same-merchant re-auth (the missing-permissions flow)
  // keeps its trends. Seeding of the new baseline waits until the initial
  // sync settles (see trackCatalogHistory), so the merchant starts at 0.
  if (!previous || merchantChanged) {
    await prisma.catalogCountsDay.deleteMany({ where: { shop } });
  }

  await persistTokens(shop, tokens);

  // Enrich the connection with merchant profile data; non-fatal if it fails.
  try {
    const merchant = await getMerchant(shop);
    await prisma.squareConnection.update({
      where: { shop },
      data: {
        merchantName: merchant.businessName,
        mainLocationId: merchant.mainLocationId,
      },
    });
  } catch (enrichError) {
    console.error("Failed to fetch Square merchant profile", enrichError);
  }

  // Pull the catalog so the merchant lands on a populated Item Library instead
  // of an empty one with a button. Returns as soon as the RefreshLog row
  // exists — the fetch itself runs detached — so this doesn't delay the
  // redirect.
  //
  // startDeltaRefresh, not startFullRefresh, covers all three cases: a
  // first-time connect has no watermark and escalates to a full pull; a
  // reconnect of the same merchant (the missing-permissions flow) fetches only
  // what changed; and a reconnect as a *different* merchant just had its
  // watermark cleared by wipeSquareCache above, so it pulls in full too.
  //
  // It also swallows its own errors, which matters here: we are one redirect
  // from Square's consent screen, and a throw would show the merchant a 500
  // immediately after they approved.
  await startDeltaRefresh(shop);

  return redirect(embeddedDashboardUrl(request, { square: "connected" }));
};
