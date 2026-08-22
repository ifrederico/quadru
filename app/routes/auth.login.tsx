import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

import { appStoreUrl } from "../.server/marketing";

/**
 * Quadru has no login form. Installation is managed by Shopify
 * (`use_legacy_install_flow = false`), so app/shopify.server.ts deliberately
 * exports no `login` — the app never asks a merchant to type a shop domain.
 *
 * The PATH still exists, though: `authPathPrefix: "/auth"` makes `/auth/login`
 * the configured login path, and the splat route auth.$.tsx matched it. The
 * library refuses to run `authenticate.admin` on its own login path and throws
 * a 500 whose body is a message written for the app's developer ("please make
 * sure to call shopify.login() from that route instead"). Merchants — and
 * anyone else who reaches the URL — saw that sentence on the error panel.
 *
 * This route claims the path ahead of the splat and redirects instead, with the
 * same policy app/routes/_index/route.tsx applies to a standalone visit.
 */
export const loader = ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  // A shop param means Shopify (or a stale bookmark) is pointing at us with a
  // store in hand: hand it to the app, which starts the managed install flow if
  // this shop has no session yet.
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  // Otherwise there is nothing to authenticate. Installation must begin on a
  // Shopify-owned surface, so send visitors to the listing; before it is
  // published there is no listing to send them to, and the marketing page is
  // the honest fallback.
  throw redirect(appStoreUrl() ?? "/");
};
