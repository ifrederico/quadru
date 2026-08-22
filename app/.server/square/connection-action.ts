import type { ActionFunctionArgs } from "react-router";

import { authenticate } from "../../shopify.server";
import { buildAuthorizeUrl } from "./oauth";
import { disconnectSquareData } from "../teardown.server";

// Shared action for the Square connect/disconnect intents, used by both the
// dashboard and Settings so each page can host the buttons without
// duplicating the OAuth/revoke logic.
export async function squareConnectionAction({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "connect") {
    // Bind the OAuth flow to THIS authenticated session: the callback links
    // the resulting Square account to the shop stored here, never to whatever
    // shop a replayed or attacker-substituted state claims (to-do.md V9.2).
    const authorizeUrl = await buildAuthorizeUrl({
      shop: session.shop,
      sessionId: session.id,
      userId: session.onlineAccessInfo?.associated_user?.id?.toString() ?? null,
    });
    return { authorizeUrl };
  }

  if (intent === "disconnect") {
    // Drops the Square connection and everything derived from it (cached
    // catalog, refresh logs/locks) — but keeps Session rows, unlike
    // teardownShop (app/.server/teardown.server.ts), since the merchant is
    // still using the app.
    await disconnectSquareData(session.shop);
    return { disconnected: true as const };
  }

  return { ok: false as const };
}

export type SquareConnectionActionData = Awaited<
  ReturnType<typeof squareConnectionAction>
>;
