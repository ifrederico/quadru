import type { ActionFunctionArgs } from "react-router";
import { acceptLifecycleWebhook } from "../.server/shopify/lifecycle-webhook";

// Acknowledge fast, tear down durably.
//
// The teardown itself did not move: it is the same teardownShop, with the same
// install-generation guard, run by the webhook-inbox worker instead of on this
// request. Two reasons it cannot stay inline (see lifecycle-webhook.ts for the
// full argument):
//
//   1. Budget. teardownShop holds a cross-process lifecycle lock across an
//      outbound Square revoke and ~30 shop-scoped deletes, on a transaction
//      budget of up to 25s. Shopify allows five seconds to respond and asks
//      apps to queue rather than process inline.
//   2. Reachability. Verification here no longer loads or refreshes the shop's
//      offline session, which on an uninstall — the moment the merchant revoked
//      our tokens — could throw a bare 500 before any of this ran, stranding
//      the uninstall AND the shop/redact that depends on it.
//
// Every ordering guarantee the teardown documents is preserved because both
// timestamps it reasons about travel with the row: X-Shopify-Triggered-At in
// `sourceOccurredAt`, and the durable-accept instant in `receivedAt`.
//
// Webhook requests can fire more than once, including a retry that lands AFTER
// the merchant has reinstalled. teardownShop is guarded by the install
// generation (to-do.md V9.1): it refuses to wipe a newer/live installation's
// data, using X-Shopify-Triggered-At (when the uninstall was triggered) to tell
// a stale retry from a genuine uninstall. When that header is missing it cannot
// prove a live installation stale, so it preserves the live data — but it still
// RECORDS this delivery as uninstall evidence, so shop/redact backstops the
// GDPR wipe ~48h later instead of mistaking a genuinely-gone shop for a
// reinstall. A skipped teardown is a correct outcome, so the delivery is still
// acknowledged 2xx either way.
export const action = async ({ request }: ActionFunctionArgs) => {
  return acceptLifecycleWebhook(request);
};
