// -----------------------------------------------------------------------
// Opening a shop's offline Admin client, for the background and CLI callers
// that have no request to authenticate.
//
// This lives beside call.ts rather than inside either audit adapter because
// adminForShop is NOT boilerplate: it is the fix for the "[object Response]"
// incident written up at the top of ../error-detail.ts, and a helper that
// exists to stop one specific failure from being unreadable must not exist
// twice, where one copy can quietly drift out of step with the other.
// -----------------------------------------------------------------------

import { unauthenticated } from "../../shopify.server";
import { describeThrown } from "../error-detail";

/** Shopify caps a `nodes(ids:)` request at 250 ids. It is an API limit, not a
 *  per-caller batching choice, so every caller reads it from here. */
export const SHOPIFY_NODES_BATCH = 250;

/**
 * Load a shop's offline admin client, naming the step when it fails.
 *
 * `unauthenticated.admin` fails BEFORE any GraphQL call is made when the shop's
 * offline session is gone or its token can no longer be refreshed, and
 * @shopify/shopify-app-react-router reports that by throwing a bare `Response`
 * (refresh-token.ts: a failed refresh becomes `new Response(undefined, { status:
 * 500 })`), not an Error. Left alone that reaches the caller's report as
 * "[object Response]", which is what a production run actually printed and from
 * which nobody could tell the session had expired. Convert it here, where we
 * still know which step failed, into an Error carrying the status and body.
 */
export async function adminForShop(shop: string) {
  try {
    const { admin } = await unauthenticated.admin(shop);
    return admin;
  } catch (error) {
    throw new Error(
      `Shopify admin session unavailable (${await describeThrown(error)})`,
    );
  }
}
