import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { setShopifyGrantedScopesIfNewer } from "../.server/shop-settings";
import { invalidateShopifyScopes } from "../.server/shopify/access-scopes";
import { parseTriggeredAt } from "../.server/teardown.server";

export const action = async ({ request }: ActionFunctionArgs) => {
    const { payload, session, topic, shop } = await authenticate.webhook(request);
    console.log(`Received ${topic} webhook for ${shop}`);

    const current = payload.current as string[];

    // WHEN this scope set was true, not when we happened to receive it. Shopify
    // retries a failed delivery eight times over four hours with the ORIGINAL
    // payload, so a grant→revoke pair can arrive grant-last; the trigger time is
    // the only thing that orders them
    // (https://shopify.dev/changelog/updates-to-webhook-retry-mechanism).
    //
    // Falling back to receipt time when the header is missing keeps a headerless
    // delivery from being silently dropped. It cannot order a retry (receipt time
    // always moves forward), but Shopify sends the header on every delivery, so
    // this is a degraded path rather than the normal one.
    const observedAt = parseTriggeredAt(request) ?? new Date();

    // Session.scope alone is NOT enough (to-do.md P1-3.3). It is keyed to a
    // session row, it is only ever consulted by the OAuth library, and the
    // inventory write paths run on a worker that has no session in hand. The
    // grant is therefore ALSO persisted on ShopSettings, which is what the
    // webhook hot path reads, and the per-process cache is dropped so a
    // revocation takes effect on the next call rather than up to a TTL later.
    //
    // Written unconditionally with respect to the SESSION — outside the
    // `if (session)` below — because a scope change for a shop whose session row
    // is momentarily missing is exactly the case where a stale grant would keep
    // authorizing writes. It is NOT written unconditionally with respect to
    // ORDER: a stale retry must never restore scopes the merchant has since
    // revoked.
    // Session.scope rides in the SAME transaction as the settings write (see
    // setShopifyGrantedScopesIfNewer): it is the library's own re-auth signal,
    // and letting it be written outside the recency decision would let an
    // older overlapping delivery restore a revoked, wider scope string after
    // losing the settings race — or leave the two stores permanently split if
    // one write failed.
    if (Array.isArray(current)) {
        const applied = await setShopifyGrantedScopesIfNewer(
            shop,
            current,
            observedAt,
            session?.id ?? null,
        );
        if (!applied) {
            console.log(
                `Ignoring stale ${topic} for ${shop}: a newer scope observation is already stored (triggeredAt=${observedAt.toISOString()}).`,
            );
        }
    }

    // Always: the cache is a read-through of ShopSettings, and dropping it on a
    // declined write costs one re-read while guaranteeing no process keeps
    // serving a grant it read before the newer one landed.
    invalidateShopifyScopes(shop);

    return new Response();
};
