import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

import { verifySignedState } from "../.server/square/oauth";
import { authorizationCompletionUrl } from "../.server/square/oauth-navigation";

// Square must redirect to a public top-level URL, so this endpoint cannot rely
// on an embedded Shopify session. It deliberately performs NO token exchange
// and NO account linking. It verifies only the server-signed routing state,
// then sends the browser through Shopify Admin so the authenticated completion
// route can bind the grant to the same shop/session/user that started it.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const verified = state ? verifySignedState(state) : null;
  if (!state || !verified) {
    throw new Response("Invalid or expired state parameter", { status: 400 });
  }

  const params: Record<string, string> = { state };
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (code) params.code = code;
  if (error) params.error = error;

  return redirect(authorizationCompletionUrl(verified.shop, params));
};
