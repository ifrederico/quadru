import type { ActionFunctionArgs } from "react-router";
import { acceptLifecycleWebhook } from "../.server/shopify/lifecycle-webhook";

// Mandatory GDPR compliance webhook. Fires ~48h after app/uninstalled — wide
// enough for the merchant to have reinstalled in between. teardownShop is
// guarded by the install generation (to-do.md V9.1): for a redact it refuses to
// wipe only when our own rows prove a reinstall — a recorded uninstall followed
// by a LATER authorization (installedAt > uninstalledAt) — and otherwise performs
// the final GDPR wipe. Because every app/uninstalled delivery is recorded even
// when it is not acted on, a genuinely-gone shop can never present that proof, so
// it is redacted rather than retained. Skipping destruction is not a delivery
// failure, so this still acknowledges 2xx.
//
// Like app/uninstalled, the wipe is now DEFERRED to the webhook-inbox worker
// rather than run inline (see lifecycle-webhook.ts): the same teardown, the same
// guard, off a request Shopify expects an answer to within five seconds. It also
// matters for reachability — this route runs after the uninstall has already
// deleted the shop's Session rows, and verifying without the library's session
// path removes the last way a dead token can block the mandatory wipe.
export const action = async ({ request }: ActionFunctionArgs) => {
  return acceptLifecycleWebhook(request);
};
