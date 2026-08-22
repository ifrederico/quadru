import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useRevalidator,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { SaveBar, useAppBridge } from "@shopify/app-bridge-react";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  QUADRU_MONTHLY_PRICE_USD,
  QUADRU_TRIAL_DAYS,
} from "../.server/billing";
import { shopifyAppPricingConfig } from "../.server/shopify/app-pricing";
import {
  getShopSettings,
  resolveInventoryAuthority,
  setAutoLinkEnabled,
  setInventoryAuthority,
  setInventorySyncEnabled,
  setSyncLocationPair,
  type ShopSettings,
} from "../.server/shop-settings";
import { clearComparisonContextCache } from "../.server/catalog-compare";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import { SQUARE_INVENTORY_WRITE_SCOPES } from "../.server/square/oauth";
import {
  ShopifyInventoryScopeError,
  fetchShopifyLocations,
  type ShopifyLocation,
} from "../.server/shopify/locations";
import {
  SHOPIFY_INVENTORY_SCOPES,
  getShopifyGrantedScopes,
  hasShopifyScopes,
  shopifyInventoryWriteScopesFor,
  shopifyReauthorizeUrl,
} from "../.server/shopify/access-scopes";
import {
  consumePreviewToken,
  invalidateSyncConfig,
  previewReconciliation,
  type ReconcilePreview,
} from "../.server/shopify/inventory-sync";
import { enqueueReconcileJob } from "../.server/reconcile-job";
import { listSyncJobs } from "../.server/sync-jobs";
import type { loader as syncJobStatusLoader } from "./app.sync-job.status";
import { humanizeEnumValue } from "../lib/format";
import { knownLocationValue } from "../lib/location-choice";
import { FooterHelp } from "../components/FooterHelp";
import { RelativeTime } from "../components/RelativeTime";
import { SelectPopoverFilter } from "../components/SelectPopoverFilter";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const [
    settings,
    connection,
    squareLocationRows,
    shopifyLocationsResult,
    latestSyncEvent,
    latestSyncJobs,
    grantedScopesResult,
  ] = await Promise.all([
    getShopSettings(session.shop),
    getSquareConnection(session.shop),
    prisma.squareLocation.findMany({
      where: { shop: session.shop },
      orderBy: { name: "asc" },
    }),
    fetchShopifyLocations(admin).then(
      (locations) => ({
        locations,
        shopifyScopesMissing: false,
        shopifyLocationsUnavailable: false,
      }),
      (error) => {
        if (error instanceof ShopifyInventoryScopeError) {
          return {
            locations: [] as ShopifyLocation[],
            shopifyScopesMissing: true,
            shopifyLocationsUnavailable: false,
          };
        }
        // A transient Shopify failure must not take down the whole Settings
        // page: the DB-backed toggles (and turning sync OFF) still work, and
        // only enabling sync waits for locations to load again.
        console.error("Failed to load Shopify locations", error);
        return {
          locations: [] as ShopifyLocation[],
          shopifyScopesMissing: false,
          shopifyLocationsUnavailable: true,
        };
      },
    ),
    prisma.syncEvent.findFirst({
      where: { shop: session.shop },
      orderBy: { createdAt: "desc" },
    }),
    // The most recent confirmed baseline job, so a merchant who reloaded (or
    // closed the modal) re-attaches to a run that is still going instead of
    // seeing an idle page while their stock is being written.
    listSyncJobs(session.shop, { type: "RECONCILE_INVENTORY", limit: 1 }),
    // POSITIVE verification of what this shop granted (to-do.md P1-3.3),
    // rather than inferring permission from a locations query that came back
    // ACCESS_DENIED. The probe below cannot see write_inventory at all, so a
    // shop granted read_locations + read_inventory but not write_inventory
    // passed it, unlocked the toggle, and then failed on every push.
    //
    // This is also the refresh point for merchants who installed before the
    // scope release: the admin client is in hand here, so an unrecorded grant
    // is fetched and persisted, which is what lets the webhook hot path
    // consult a column instead of the API.
    getShopifyGrantedScopes(session.shop, admin).then(
      (granted) => ({ granted, scopesUnavailable: false }),
      (error) => {
        // "We couldn't ask" is NOT "you didn't grant it": telling a
        // fully-authorized merchant to reauthorize because Shopify was
        // briefly unreachable is its own bug. Treated like a transient
        // locations failure instead — enabling waits, nothing accuses.
        console.error("Failed to read granted Shopify scopes", error);
        return { granted: [] as string[], scopesUnavailable: true };
      },
    ),
  ]);
  const [latestSyncJob] = latestSyncJobs;
  const shopifyScopesMissing =
    !grantedScopesResult.scopesUnavailable &&
    !hasShopifyScopes(grantedScopesResult.granted, SHOPIFY_INVENTORY_SCOPES);

  return {
    ...settings,
    billing: {
      shopifyAppPricing: Boolean(shopifyAppPricingConfig(session.shop)),
      monthlyPriceUsd: QUADRU_MONTHLY_PRICE_USD,
      trialDays: QUADRU_TRIAL_DAYS,
    },
    // Normalized to ISO here so the client never has to care whether the
    // serializer preserved the Date (lastSyncAt gets the same treatment).
    baselineConfirmedAt: settings.baselineConfirmedAt?.toISOString() ?? null,
    squareConnected: Boolean(connection),
    connectionUnhealthy: Boolean(connection?.authFailedAt),
    canWriteSquareInventory: hasSquareScopes(
      connection?.scopes ?? "",
      SQUARE_INVENTORY_WRITE_SCOPES,
    ),
    squareLocations: squareLocationRows.map((location) => ({
      value: location.squareLocationId,
      label: location.name,
    })),
    shopifyLocations: shopifyLocationsResult.locations.map((location) => ({
      value: location.id,
      label: location.name,
    })),
    // The grant is the authority; the locations probe is kept only as
    // corroboration. If Shopify answered ACCESS_DENIED to a query we believe
    // we are allowed to make, the grant we hold is wrong and the merchant
    // still needs to reauthorize.
    shopifyScopesMissing:
      shopifyScopesMissing || shopifyLocationsResult.shopifyScopesMissing,
    shopifyScopesUnavailable: grantedScopesResult.scopesUnavailable,
    // Where "approve the updated permissions" actually goes. Managed
    // installation shows the permission request when the app is opened FROM
    // the admin, so this is a real destination rather than an instruction.
    reauthorizeUrl: shopifyReauthorizeUrl(session.shop),
    shopifyLocationsUnavailable:
      shopifyLocationsResult.shopifyLocationsUnavailable,
    lastSyncStatus: latestSyncEvent?.status ?? null,
    lastSyncAt: latestSyncEvent?.createdAt.toISOString() ?? null,
    // Only a job that is still queued/running is worth re-attaching to; a
    // finished one is already reflected in baselineConfirmedAt above.
    activeSyncJobId:
      latestSyncJob && latestSyncJob.active ? latestSyncJob.id : null,
  };
};

async function saveSyncLocationPair(
  shop: string,
  pair: Parameters<typeof setSyncLocationPair>[1],
): Promise<ShopSettings> {
  try {
    return await setSyncLocationPair(shop, pair);
  } finally {
    // Invalidate even when the database response is uncertain. A commit can
    // succeed server-side while its response is lost; retaining an enabled
    // cached configuration in that case is less safe than forcing a reread.
    try {
      invalidateSyncConfig(shop);
    } finally {
      clearComparisonContextCache(shop);
    }
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "auto-link") {
    const autoLinkEnabled = formData.get("autoLinkEnabled") === "true";
    return setAutoLinkEnabled(session.shop, autoLinkEnabled);
  }

  // Every rejection below is MERCHANT INPUT, so it RETURNS a message the row
  // renders in place. These used to `throw new Response(400)`, which is not a
  // validation channel: a thrown Response escapes the route, hits the root
  // boundary, and replaces the entire embedded app with "Something went wrong
  // — Reference: 400". An unfinished pair read as a crashed app, and the
  // merchant lost the page they were half-way through configuring.
  if (intent === "link-locations") {
    const squareLocationId = String(
      formData.get("squareLocationId") ?? "",
    ).trim();
    const shopifyLocationGid = String(
      formData.get("shopifyLocationGid") ?? "",
    ).trim();
    // The button that submits this is disabled until both sides are chosen, so
    // an empty side means the guard was bypassed — a stale tab, a double
    // submit, or a client that never applied the disabled state. Say what is
    // missing rather than asking the database about "".
    if (!squareLocationId || !shopifyLocationGid) {
      return {
        locationLinkError:
          "Choose one Shopify location and one Square location before linking.",
      };
    }
    // Only a Square location this shop actually has (reconciliation trusts
    // the id), and only a well-formed Shopify location gid.
    const known = await prisma.squareLocation.findUnique({
      where: {
        shop_squareLocationId: {
          shop: session.shop,
          squareLocationId,
        },
      },
    });
    if (!known) {
      return {
        locationLinkError:
          "That Square location is no longer on this Square account. Refresh the connection above and choose again.",
      };
    }
    if (!/^gid:\/\/shopify\/Location\/\d+$/.test(shopifyLocationGid)) {
      return {
        locationLinkError:
          "That Shopify location could not be read. Reload this page and choose again.",
      };
    }
    return saveSyncLocationPair(session.shop, {
      squareSyncLocationId: squareLocationId,
      shopifyLocationGid,
    });
  }

  if (intent === "unlink-locations") {
    return saveSyncLocationPair(session.shop, null);
  }

  if (intent === "set-inventory-authority") {
    const inventoryAuthority = String(formData.get("inventoryAuthority") ?? "");
    if (inventoryAuthority !== "SQUARE" && inventoryAuthority !== "SHOPIFY") {
      throw new Response("Invalid source of truth", { status: 400 });
    }
    const result = await setInventoryAuthority(
      session.shop,
      inventoryAuthority,
    );
    // The setter above also just forced inventorySyncEnabled back off, so the
    // cached config (which may still say "enabled", under the old authority)
    // must not outlive that.
    invalidateSyncConfig(session.shop);
    return result;
  }

  if (intent === "inventory-sync") {
    const inventorySyncEnabled =
      formData.get("inventorySyncEnabled") === "true";
    if (inventorySyncEnabled) {
      // The shop's own Shopify grant first (to-do.md P1-3.3). Checked ahead of
      // the eligibility conjunction below rather than folded into it, because
      // it is a different KIND of check: a permission that exists outside this
      // app's settings and can be withdrawn without touching them. Read from
      // the persisted/cached grant, no API call on the enable path.
      //
      // Verified positively instead of waiting for the first push to fail:
      // that is exactly the hole this closes. A shop with read_locations and
      // read_inventory but no write_inventory answers the old ACCESS_DENIED
      // probe cleanly, so the toggle unlocked and every subsequent write
      // errored.
      //
      // The WHOLE inventory scope set, not just the write scope, and the same
      // set the loader derives shopifyScopesMissing from. A server gate that
      // checks less than the client gate it backstops is not a gate: a shop
      // with write_inventory but no read_locations would be refused by the UI
      // and accepted by a replayed POST, which is precisely the request this
      // exists to catch. Required under BOTH authorities, because the live
      // Square -> Shopify direction applies Square counts to Shopify either
      // way (absolute push under SQUARE, delta under SHOPIFY), and enabling sync
      // turns that direction on regardless of which side is authoritative.
      const grantedScopes = await getShopifyGrantedScopes(session.shop);
      if (!hasShopifyScopes(grantedScopes, SHOPIFY_INVENTORY_SCOPES)) {
        throw new Response(
          "Quadru doesn't have permission to update inventory in Shopify. Open Quadru from the Shopify admin and approve the updated permissions, then try again.",
          { status: 403 },
        );
      }
      // Server-side gate, not just a disabled switch in the UI: a stale
      // render or replayed request must not enable sync for a shop whose
      // mapping is incomplete, whose Square connection can't write inventory
      // (the Square-writing direction would then error on every webhook), or
      // who never confirmed a baseline for this pair + authority. The
      // authority itself is no longer a prerequisite — every shop has one,
      // Shopify unless they changed it — and the baseline below is the
      // consent that matters: it is reviewed UNDER an authority, so a shop
      // that never opened the chooser still confirmed a diff computed the way
      // this sync will run. Turning OFF is always allowed.
      const [settings, connection] = await Promise.all([
        getShopSettings(session.shop),
        getSquareConnection(session.shop),
      ]);
      const eligible =
        Boolean(settings.squareSyncLocationId) &&
        Boolean(settings.shopifyLocationGid) &&
        settings.baselineConfirmedAt !== null &&
        hasSquareScopes(
          connection?.scopes ?? "",
          SQUARE_INVENTORY_WRITE_SCOPES,
        );
      if (!eligible) {
        throw new Response(
          "Inventory sync needs both locations mapped, Square inventory permissions, and a confirmed baseline from Review and sync",
          { status: 400 },
        );
      }
    }
    // No detached reconcile on enable anymore: the confirmed baseline that
    // unlocked this toggle already asserted every linked variant, and a
    // silent re-assert on every later re-enable is exactly the kind of
    // unreviewed write the consent layer exists to prevent. Drift that
    // accumulates while sync is off shows up in the discrepancy banner and
    // goes through Review and sync.
    const result = await setInventorySyncEnabled(
      session.shop,
      inventorySyncEnabled,
    );
    invalidateSyncConfig(session.shop);
    return result;
  }

  // The dry-run half of Review and sync: reads both platforms, writes
  // nothing. Errors surface as a message the modal can show — an empty diff
  // and a failed read must not look alike.
  if (intent === "preview-sync") {
    try {
      const preview = await previewReconciliation(session.shop);
      if (!preview) {
        return {
          previewError:
            "Link a Shopify and Square location before reviewing a sync.",
        };
      }
      return { preview };
    } catch (error) {
      console.error(`Reconcile preview failed for ${session.shop}`, error);
      return {
        previewError:
          "Couldn't read current inventory from both platforms. Try again in a moment.",
      };
    }
  }

  // The confirm half: the merchant saw the diff and approved it. This request
  // VALIDATES the consent, ENQUEUES a durable job (to-do.md P2-8.2) and returns
  // its id — it does not run the sweep. Holding a browser request open through
  // a multi-minute reconcile lost the outcome to any deploy or proxy timeout,
  // with writes already part-landed. Accepting the job stamps NOTHING: the
  // baseline is stamped by the handler, and only after a run that completed
  // with zero errors (see app/.server/reconcile-job.ts).
  if (intent === "confirm-sync") {
    // Read before the gate below because the gate depends on the authority,
    // and reads change nothing: the one-shot token is still consumed after
    // both, and the eligibility conjunction still runs on this same pair.
    const [settings, connection] = await Promise.all([
      getShopSettings(session.shop),
      getSquareConnection(session.shop),
    ]);
    // Shopify's inventory write grant, checked BEFORE the token is consumed
    // (to-do.md P1-3.3): the preview token is one-shot, and burning a
    // merchant's review on a permission problem would force them to re-read a
    // diff they already read. Returned as a rejection the modal renders, not a
    // thrown 400 — the merchant did nothing wrong and there is a concrete next
    // step.
    //
    // Scoped to what THIS baseline would write. Under SHOPIFY authority the
    // reconcile reads Shopify levels and writes Square, issuing no Shopify
    // inventory mutation, so refusing it for a missing write_inventory would
    // block a review that needs no such permission. The same rule the job
    // handler applies when it re-checks the grant at execution time.
    // OPERATOR suspension, checked before the token is consumed for the same
    // reason the scope check is: the review is one-shot and must not be burned
    // on a condition the merchant cannot do anything about.
    //
    // Without this, containment leaks: an operator can suspend a shop and
    // dead-letter its queued baselines, and a merchant clicking "Review and
    // sync" a second later queues a FRESH one behind them. Refusing here is
    // what makes the runbook's claim to have stopped writes true.
    if (settings.inventorySyncSuspendedAt) {
      // Any confirmRejected disables the Confirm button, so the copy must not
      // ask for an in-place retry: the only live affordance is closing and
      // reopening the modal, which mints a fresh preview. Opening sentence
      // deliberately matches SUSPENDED_BASELINE_MESSAGE (one hold, one voice).
      return {
        confirmRejected:
          "Inventory sync is paused for this store while we look into a problem. Close and reopen Review and sync once it resumes, or contact support.",
      };
    }
    const confirmWriteScopes = shopifyInventoryWriteScopesFor(
      resolveInventoryAuthority(settings.inventoryAuthority),
    );
    if (confirmWriteScopes.length > 0) {
      const confirmGrantedScopes = await getShopifyGrantedScopes(session.shop);
      if (!hasShopifyScopes(confirmGrantedScopes, confirmWriteScopes)) {
        return {
          confirmRejected:
            "Quadru doesn't have permission to update inventory in Shopify. Open Quadru from the Shopify admin, approve the updated permissions, then review again.",
        };
      }
    }
    // The token binds this confirm to the preview that was actually shown:
    // no token, an expired one, or one issued for a different regime means
    // the merchant did not review what this request would do.
    const token = String(formData.get("confirmToken") ?? "");
    const reviewed = token ? consumePreviewToken(token, session.shop) : null;
    if (!reviewed) {
      return {
        confirmRejected:
          "This review has expired. Close and reopen Review and sync to see the current numbers.",
      };
    }

    const eligible =
      Boolean(settings.squareSyncLocationId) &&
      Boolean(settings.shopifyLocationGid) &&
      hasSquareScopes(connection?.scopes ?? "", SQUARE_INVENTORY_WRITE_SCOPES);
    if (!eligible) {
      throw new Response(
        "Confirming a sync needs both locations mapped and Square inventory permissions",
        { status: 400 },
      );
    }
    // The regime the merchant reviewed must still be the regime this write
    // would run under. Quantities are deliberately not compared — a live
    // store moves between review and click.
    const currentAuthority = resolveInventoryAuthority(
      settings.inventoryAuthority,
    );
    if (
      reviewed.authority !== currentAuthority ||
      reviewed.squareLocationId !== settings.squareSyncLocationId ||
      reviewed.shopifyLocationGid !== settings.shopifyLocationGid
    ) {
      return {
        confirmRejected:
          "Locations or the primary source changed since you reviewed. Reopen Review and sync.",
      };
    }

    // Frozen with the job: the reviewed regime (straight off the consumed
    // token, never re-derived) plus WHICH provider state the diff was computed
    // against. The worker re-checks all of it before executing and dead-letters
    // the job if any of it drifted — a confirmation is only valid for the
    // regime it was given under.
    const reviewedLinkCount = await prisma.variantLink.count({
      where: {
        shop: session.shop,
        status: "ACTIVE",
        inventoryItemId: { not: null },
      },
    });
    const { job, blockedByActive } = await enqueueReconcileJob({
      shop: session.shop,
      authority: reviewed.authority,
      squareLocationId: reviewed.squareLocationId,
      shopifyLocationGid: reviewed.shopifyLocationGid,
      reviewToken: token,
      squareConnectionGeneration: connection?.connectedAt ?? null,
      catalogSnapshotAt: connection?.catalogSyncedAt ?? null,
      progressTotal: reviewedLinkCount,
    });
    if (blockedByActive) {
      return {
        confirmRejected:
          "A sync is already running for this store. Wait for it to finish, then review again.",
      };
    }

    // Queued — not synced, and deliberately not "confirmed baseline". The UI
    // polls /app/sync-job/status with this id.
    return { confirmed: true as const, jobId: job.id };
  }

  throw new Response("Unknown settings action", { status: 400 });
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

const SYNC_SETTINGS_SAVE_BAR = "sync-settings-save-bar";
const REVIEW_SYNC_MODAL_ID = "review-sync-modal";
// Matches the dashboard's refresh poll: fast enough that a short baseline
// doesn't look stuck, cheap enough (one indexed row read) to hold for a long one.
const SYNC_JOB_POLL_INTERVAL_MS = 2000;

export default function Settings() {
  const settings = useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  // Each of these four fetchers submits exactly one intent, and every intent
  // but sync-now returns the full ShopSettings row — typed directly as that
  // (rather than `typeof action`) so this shared multi-intent action doesn't
  // force every settings fetcher's `.data` into a union with sync-now's
  // unrelated `{ syncNowStarted }` shape.
  const linkSettingsFetcher = useFetcher<ShopSettings>();
  // Either the saved settings or a rejection the row shows in place: linking
  // validates merchant input, and the two outcomes travel on the same fetcher.
  const locationLinkFetcher = useFetcher<
    ShopSettings | { locationLinkError: string }
  >();
  const inventoryAuthorityFetcher = useFetcher<ShopSettings>();
  const inventorySyncFetcher = useFetcher<ShopSettings>();
  const previewFetcher = useFetcher<
    { preview: ReconcilePreview } | { previewError: string }
  >();
  // Confirming no longer returns a finished sync — it returns the id of the
  // durable job that will run it (P2-8.2).
  const confirmFetcher = useFetcher<
    { confirmed: true; jobId: string } | { confirmRejected: string }
  >();
  const jobStatusFetcher = useFetcher<typeof syncJobStatusLoader>();
  const revalidator = useRevalidator();

  const confirmData = confirmFetcher.data ?? null;
  // A job id from THIS confirm wins; otherwise re-attach to whatever the loader
  // says is still running, so a reload mid-sync doesn't lose the progress view.
  const syncJobId =
    confirmData && "confirmed" in confirmData
      ? confirmData.jobId
      : settings.activeSyncJobId;
  const syncJob = jobStatusFetcher.data?.job ?? null;
  // A poll that came back with no row at all: the id doesn't resolve for this
  // shop (purged, or never ours). Stop rather than spin forever.
  const syncJobUnknown =
    jobStatusFetcher.data !== undefined && jobStatusFetcher.data.job === null;
  // Before the first poll lands there is no row yet — a just-enqueued job is
  // running by definition, so don't render it as finished.
  const syncJobActive = Boolean(
    syncJobId &&
    !syncJobUnknown &&
    (syncJob === null || syncJob.id !== syncJobId || syncJob.active),
  );
  const syncJobSucceeded =
    syncJob !== null &&
    syncJob.id === syncJobId &&
    syncJob.status === "COMPLETED";
  const syncJobFailed =
    syncJob !== null &&
    syncJob.id === syncJobId &&
    !syncJob.active &&
    syncJob.status !== "COMPLETED";

  // Poll while the job is queued or running; the resource route scopes the
  // lookup by shop, so the id alone grants nothing.
  useEffect(() => {
    if (!syncJobId || !syncJobActive) return;
    const load = () =>
      jobStatusFetcher.load(
        `/app/sync-job/status?jobId=${encodeURIComponent(syncJobId)}`,
      );
    load();
    const timer = setInterval(load, SYNC_JOB_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
    // jobStatusFetcher's identity is stable across renders in React Router;
    // only re-arm when the job or its running-ness actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncJobId, syncJobActive]);

  // Once the poll observes a terminal status, tell the merchant and pull fresh
  // loader data — a stamped baseline unlocks the enable toggle.
  const settledJobRef = useRef<string | null>(null);
  useEffect(() => {
    if (!syncJobId || !syncJob || syncJob.id !== syncJobId || syncJob.active) {
      return;
    }
    if (settledJobRef.current === syncJobId) return;
    settledJobRef.current = syncJobId;
    shopify.toast.show(
      syncJob.status === "COMPLETED"
        ? `Baseline synced: ${syncJob.message ?? "sync finished"}`
        : "Sync didn't finish. Open Review and sync for details.",
    );
    revalidator.revalidate();
  }, [syncJobId, syncJob, shopify, revalidator]);

  const submittedAutoLink =
    linkSettingsFetcher.formData?.get("autoLinkEnabled");
  const autoLinkEnabled =
    submittedAutoLink != null
      ? submittedAutoLink === "true"
      : (linkSettingsFetcher.data?.autoLinkEnabled ?? settings.autoLinkEnabled);
  const linkSettingsBusy = linkSettingsFetcher.state !== "idle";

  // The location link follows the classes-app pattern: a switch reveals
  // the pair row as DRAFTS and the contextual save bar commits them, so
  // turning the switch off and saving unlinks. Saved values read through
  // the fetcher first so the row settles before the loader revalidates.
  const locationLinkData = locationLinkFetcher.data;
  // A rejection carries no saved pair, so the row must keep reading the values
  // it already had rather than treating the failure as an unlink.
  const locationLinkError =
    locationLinkData && "locationLinkError" in locationLinkData
      ? locationLinkData.locationLinkError
      : null;
  const savedLocationLink =
    locationLinkData && !("locationLinkError" in locationLinkData)
      ? locationLinkData
      : null;
  const squareSyncLocationId =
    savedLocationLink?.squareSyncLocationId ??
    settings.squareSyncLocationId ??
    "";
  const shopifyLocationGid =
    savedLocationLink?.shopifyLocationGid ?? settings.shopifyLocationGid ?? "";
  const locationLinkBusy = locationLinkFetcher.state !== "idle";
  const [squareLocationDraft, setSquareLocationDraft] = useState(
    settings.squareSyncLocationId ?? "",
  );
  const [shopifyLocationDraft, setShopifyLocationDraft] = useState(
    settings.shopifyLocationGid ?? "",
  );
  // MEMBERSHIP, not truthiness. Returning to the "Select location" placeholder
  // has to disable Link again, and a draft that merely LOOKS filled is not
  // enough to prove it did: the placeholder carries value="" but a select is
  // free to hand back its label instead, and a draft holding "Select location"
  // is truthy. That is how a pair the merchant had emptied still submitted,
  // and why the server answered "Unknown Square location" for what the row
  // showed as nothing chosen. Only an id the store actually has may be linked,
  // which also covers a saved location that has since left the account.
  const squareLocationChosen = settings.squareLocations.some(
    (location) => location.value === squareLocationDraft,
  );
  const shopifyLocationChosen = settings.shopifyLocations.some(
    (location) => location.value === shopifyLocationDraft,
  );
  const linkActionDisabled =
    locationLinkBusy ||
    !squareLocationChosen ||
    !shopifyLocationChosen ||
    (squareLocationDraft === squareSyncLocationId &&
      shopifyLocationDraft === shopifyLocationGid);
  const submittedAuthority =
    inventoryAuthorityFetcher.formData?.get("inventoryAuthority");
  // Always one of the two platforms: the column defaults to SHOPIFY, so there
  // is no unchosen state to render around.
  const inventoryAuthority =
    submittedAuthority != null
      ? String(submittedAuthority)
      : (inventoryAuthorityFetcher.data?.inventoryAuthority ??
        settings.inventoryAuthority);
  const inventoryAuthorityBusy = inventoryAuthorityFetcher.state !== "idle";
  // Picking in the popover only edits a draft; the admin's contextual save
  // bar (Save / Discard in the top header) commits or reverts it, exactly
  // like a native admin form. Nothing is submitted until Save.
  const [authorityDraft, setAuthorityDraft] = useState(
    settings.inventoryAuthority,
  );
  const savedAuthority = inventoryAuthority;
  const authorityDirty = authorityDraft !== savedAuthority;
  const settingsDirty = authorityDirty;
  const settingsSaving = inventoryAuthorityBusy;

  useEffect(() => {
    if (settingsDirty) {
      void shopify.saveBar.show(SYNC_SETTINGS_SAVE_BAR);
    } else {
      void shopify.saveBar.hide(SYNC_SETTINGS_SAVE_BAR);
    }
  }, [settingsDirty, shopify]);

  // Shopify's settings pattern pairs the save bar with a saved toast; the
  // switches deliberately stay silent (their state flip is the feedback).
  const [saveRequested, setSaveRequested] = useState(false);
  useEffect(() => {
    if (saveRequested && !settingsSaving && !settingsDirty) {
      shopify.toast.show("Settings saved");
      setSaveRequested(false);
    }
  }, [saveRequested, settingsSaving, settingsDirty, shopify]);

  // Link and Unlink are explicit in-card actions (not save-bar fields), so
  // they confirm themselves the moment their submission settles.
  const lastLocationIntentRef = useRef<"link" | "unlink" | null>(null);
  useEffect(() => {
    if (
      locationLinkFetcher.state === "idle" &&
      locationLinkFetcher.data &&
      lastLocationIntentRef.current
    ) {
      // Only a saved pair confirms. A rejection already answers in the row's
      // banner, and toasting "Locations linked" over it would tell the
      // merchant the opposite of what just happened.
      if (!("locationLinkError" in locationLinkFetcher.data)) {
        shopify.toast.show(
          lastLocationIntentRef.current === "link"
            ? "Locations linked"
            : "Locations unlinked",
        );
      }
      lastLocationIntentRef.current = null;
    }
  }, [locationLinkFetcher.state, locationLinkFetcher.data, shopify]);

  const submittedInventorySync = inventorySyncFetcher.formData?.get(
    "inventorySyncEnabled",
  );
  // No fetcher.data fallback here, unlike the single-writer toggles above:
  // the location setters also write this field (a remap turns sync off), so
  // a stale toggle response must not shadow the revalidated loader value.
  // formData covers the in-flight window; it persists through the fetcher's
  // loading state, by which point settings has revalidated.
  const inventorySyncEnabled =
    submittedInventorySync != null
      ? submittedInventorySync === "true"
      : settings.inventorySyncEnabled;
  const inventorySyncBusy = inventorySyncFetcher.state !== "idle";
  const previewBusy = previewFetcher.state !== "idle";
  const confirmBusy = confirmFetcher.state !== "idle";
  const previewData = previewFetcher.data;
  const preview =
    previewData && "preview" in previewData ? previewData.preview : null;
  const previewError =
    previewData && "previewError" in previewData
      ? previewData.previewError
      : null;
  // The diff stays on screen underneath the job's progress, so the merchant can
  // see what is being applied while it runs.
  const confirmRejected =
    confirmData && "confirmRejected" in confirmData
      ? confirmData.confirmRejected
      : null;

  const locationsMapped = Boolean(squareSyncLocationId && shopifyLocationGid);
  const squareLocationName =
    settings.squareLocations.find(
      (location) => location.value === squareSyncLocationId,
    )?.label ?? "Square location";
  const shopifyLocationName =
    settings.shopifyLocations.find(
      (location) => location.value === shopifyLocationGid,
    )?.label ?? "Shopify location";
  // The loader value is enough here — confirm-sync triggers a revalidation,
  // so a just-earned baseline unlocks the toggle without a reload.
  const baselineConfirmed = settings.baselineConfirmedAt !== null;
  const canEnableInventorySync =
    locationsMapped &&
    baselineConfirmed &&
    !settings.shopifyScopesMissing &&
    // An unverifiable grant is not a verified one: enabling waits until the
    // check succeeds. The server refuses it anyway.
    !settings.shopifyScopesUnavailable &&
    !settings.shopifyLocationsUnavailable &&
    !settings.connectionUnhealthy &&
    settings.canWriteSquareInventory;
  const canReviewSync =
    locationsMapped &&
    !settings.shopifyScopesMissing &&
    !settings.shopifyScopesUnavailable &&
    !settings.shopifyLocationsUnavailable &&
    !settings.connectionUnhealthy &&
    settings.canWriteSquareInventory;
  // Turning sync OFF must always be possible: a merchant whose scopes lapsed
  // after enabling would otherwise be locked into a half-working sync with a
  // disabled switch as their only control.
  const inventorySyncDisabled =
    inventorySyncBusy || (!inventorySyncEnabled && !canEnableInventorySync);

  return (
    <>
      <s-page heading="Settings">
        <s-section accessibilityLabel="Preferences">
          {/* The boundary statement lives in the tooltip: everything in this
            card is read-only awareness (our cache, our link rows); the only
            card that can change inventory is Inventory sync below. */}
          <s-box paddingBlockEnd="base">
            <s-stack direction="inline" gap="small-400" alignItems="center">
              <s-heading>Preferences</s-heading>
              <s-icon
                type="info"
                color="subdued"
                interestFor="preferences-section-tooltip"
              />
              <s-tooltip id="preferences-section-tooltip">
                These settings only read from Shopify and Square. They never
                change anything on either platform.
              </s-tooltip>
            </s-stack>
          </s-box>
          <s-box border="base" borderRadius="base">
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr auto"
                alignItems="center"
                gap="base"
              >
                <s-icon type="store" color="base" />
                <s-box>
                  <s-heading>Primary source</s-heading>
                  {/* Keyed off the DRAFT so the sentence previews the meaning
                    of the pending pick before Save commits it. */}
                  <s-paragraph color="subdued">
                    {authorityDraft === "SQUARE"
                      ? "When inventory counts disagree, Square wins."
                      : "When inventory counts disagree, Shopify wins."}
                  </s-paragraph>
                </s-box>
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  {inventoryAuthorityBusy && (
                    <s-spinner
                      accessibilityLabel="Saving primary source"
                      size="base"
                    />
                  )}
                  <SelectPopoverFilter
                    popoverId="primary-source-filter"
                    accessibilityLabel="Select your primary source platform"
                    triggerVariant="button"
                    value={authorityDraft}
                    // Two platforms, no third state: every shop starts on
                    // Shopify and can move to Square, so there is nothing to
                    // "unset" back to.
                    options={[
                      { value: "SHOPIFY", label: "Shopify" },
                      { value: "SQUARE", label: "Square" },
                    ]}
                    onChange={(value) => setAuthorityDraft(value)}
                  />
                </s-stack>
              </s-grid>
            </s-box>
            <s-divider />
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr auto"
                alignItems="center"
                gap="base"
              >
                <s-icon type="product" color="base" />
                <s-box>
                  <s-stack
                    direction="inline"
                    gap="small-400"
                    alignItems="center"
                  >
                    <s-heading>Product matching</s-heading>
                    <s-icon
                      type="info"
                      color="subdued"
                      interestFor="product-matching-tooltip"
                    />
                    <s-tooltip id="product-matching-tooltip">
                      Ambiguous matches still require review.
                    </s-tooltip>
                  </s-stack>
                  <s-paragraph color="subdued">
                    {settings.squareConnected
                      ? "Automatically links products with complete, globally unique one-to-one SKU matches."
                      : "Automatic product matching starts once Square is connected."}
                  </s-paragraph>
                </s-box>
                {/* checked is spread only when true: checked={false}
                  server-renders a checked="false" attribute, which a custom
                  element reads as on — the switch would flash enabled on
                  page load before hydration corrects it. */}
                <s-switch
                  label="Auto-link exact SKU matches"
                  labelAccessibilityVisibility="exclusive"
                  {...(autoLinkEnabled ? { checked: true } : {})}
                  disabled={linkSettingsBusy || !settings.squareConnected}
                  onChange={(event) =>
                    linkSettingsFetcher.submit(
                      {
                        intent: "auto-link",
                        autoLinkEnabled: String(event.currentTarget.checked),
                      },
                      { method: "post" },
                    )
                  }
                />
              </s-grid>
            </s-box>
          </s-box>
        </s-section>

        <s-section heading="Inventory sync">
          {/* The advisory states the real consequence (counts on the
            non-chosen side get overwritten, then keep updating) and the
            real limit (never products, only counts). Deliberately NOT the
            competitor-style "products may be removed" warning: this app
            has no code path that removes products, and claiming a danger
            that doesn't exist is as misleading as hiding one that does.
            "Edits" is deliberately not promised: the Square-authoritative
            reconcile flips inventory tracking on for untracked linked
            variants, which is a product-settings change. */}
          <s-banner tone="info">
            <s-paragraph>
              Turning sync on overwrites inventory counts at the secondary
              platform&rsquo;s linked location. It never adds or removes
              products.
            </s-paragraph>
          </s-banner>
          <s-box border="base" borderRadius="base">
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr"
                alignItems="center"
                gap="base"
              >
                <s-icon type="location" color="base" />
                <s-box>
                  {/* Named "Sync locations" rather than "Locations" because the
                    pair is not decoration: inventory sync REFUSES to run
                    without it. reconcileInventory returns not_configured when
                    either side is unset (app/.server/shopify/inventory-sync.ts),
                    and the webhook paths return early on the same condition, so
                    an unlinked shop silently does nothing rather than failing
                    somewhere the merchant would see. The tooltip states that
                    invariant where the decision is made. */}
                  <s-stack
                    direction="inline"
                    gap="small-400"
                    alignItems="center"
                  >
                    <s-heading>Sync locations</s-heading>
                    <s-icon
                      type="info"
                      color="subdued"
                      interestFor="sync-locations-tooltip"
                    />
                    <s-tooltip id="sync-locations-tooltip">
                      Inventory only syncs if locations are connected.
                    </s-tooltip>
                  </s-stack>
                  <s-paragraph color="subdued">
                    {locationsMapped
                      ? `${shopifyLocationName} and ${squareLocationName} are linked. Sync runs only between this pair; every other location is never touched.`
                      : "Link one Shopify location with one Square location so sync knows where inventory lives."}
                  </s-paragraph>
                </s-box>
              </s-grid>
              <s-box paddingBlockStart="base">
                <s-box background="subdued" borderRadius="base" padding="base">
                  <s-stack direction="block" gap="base">
                    <s-grid
                      gridTemplateColumns="minmax(0, 1fr) auto"
                      gap="small-400"
                      alignItems="end"
                    >
                      <s-grid
                        gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
                        gap="base"
                      >
                        <s-select
                          label="Shopify location"
                          value={shopifyLocationDraft}
                          disabled={
                            locationLinkBusy ||
                            settings.shopifyLocations.length === 0
                          }
                          onChange={(event) =>
                            setShopifyLocationDraft(
                              knownLocationValue(
                                settings.shopifyLocations,
                                (event.target as HTMLSelectElement).value,
                              ),
                            )
                          }
                        >
                          <s-option value="">Select location</s-option>
                          {settings.shopifyLocations.map((location) => (
                            <s-option
                              key={location.value}
                              value={location.value}
                            >
                              {location.label}
                            </s-option>
                          ))}
                        </s-select>
                        <s-select
                          label="Square location"
                          value={squareLocationDraft}
                          disabled={
                            locationLinkBusy ||
                            settings.squareLocations.length === 0
                          }
                          onChange={(event) =>
                            setSquareLocationDraft(
                              knownLocationValue(
                                settings.squareLocations,
                                (event.target as HTMLSelectElement).value,
                              ),
                            )
                          }
                        >
                          <s-option value="">Select location</s-option>
                          {settings.squareLocations.map((location) => (
                            <s-option
                              key={location.value}
                              value={location.value}
                            >
                              {location.label}
                            </s-option>
                          ))}
                        </s-select>
                      </s-grid>
                      {/* Real s-buttons (no height prop exists on them),
                      bottom-aligned to the fields and lifted one hair via
                      the wrapper's padding so they sit optically centered
                      on the select boxes. */}
                      <s-box paddingBlockEnd="small-500">
                        <s-grid
                          gridTemplateColumns="auto auto"
                          gap="small-200"
                          alignItems="center"
                        >
                          <s-button
                            variant="secondary"
                            disabled={linkActionDisabled}
                            onClick={() => {
                              lastLocationIntentRef.current = "link";
                              locationLinkFetcher.submit(
                                {
                                  intent: "link-locations",
                                  squareLocationId: squareLocationDraft,
                                  shopifyLocationGid: shopifyLocationDraft,
                                },
                                { method: "post" },
                              );
                            }}
                          >
                            Link locations
                          </s-button>
                          <s-button
                            variant="secondary"
                            tone="critical"
                            disabled={locationLinkBusy || !locationsMapped}
                            onClick={() => {
                              lastLocationIntentRef.current = "unlink";
                              setSquareLocationDraft("");
                              setShopifyLocationDraft("");
                              locationLinkFetcher.submit(
                                { intent: "unlink-locations" },
                                { method: "post" },
                              );
                            }}
                          >
                            Unlink
                          </s-button>
                        </s-grid>
                      </s-box>
                    </s-grid>
                    {/* In the row, not at the top of the page: the merchant is
                      looking at the two selects they just used, and this is
                      the answer to what they pressed. */}
                    {!locationLinkBusy && locationLinkError && (
                      <s-banner tone="critical">
                        <s-paragraph>{locationLinkError}</s-paragraph>
                      </s-banner>
                    )}
                  </s-stack>
                </s-box>
              </s-box>
            </s-box>
            <s-divider />
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr auto"
                alignItems="center"
                gap="base"
              >
                <s-icon type="inventory" color="base" />
                <s-box>
                  <s-heading>Sync inventory for linked products</s-heading>
                  {/* One sentence for what it does, one for who wins, one for
                    what turns it off. The old three-branch paragraph packed
                    all the mechanics into every branch; the mechanics now
                    live where they're acted on — the Review and sync row. */}
                  <s-paragraph color="subdued">
                    {`Automatically keeps inventory matched between your two linked locations. A sale or edit on either side updates the other; when the platforms disagree, ${
                      inventoryAuthority === "SQUARE" ? "Square" : "Shopify"
                    } wins. Changing locations or the primary source turns sync off until you review again.`}
                  </s-paragraph>
                  {!baselineConfirmed && (
                    <s-paragraph color="subdued">
                      Run Review and sync below first. This switch unlocks after
                      you confirm the first baseline.
                    </s-paragraph>
                  )}
                  {settings.connectionUnhealthy && (
                    <s-banner tone="warning">
                      <s-paragraph>
                        Square has stopped accepting our connection. Reconnect
                        Square from the Home page before syncing.
                      </s-paragraph>
                    </s-banner>
                  )}
                  {!settings.canWriteSquareInventory && (
                    <s-banner tone="warning">
                      <s-paragraph>
                        Reconnect Square to grant inventory permissions before
                        turning on sync.
                      </s-paragraph>
                    </s-banner>
                  )}
                  {/* Actionable, not a dead instruction. The app uses managed
                    installation, so Shopify shows the updated permission
                    request when the app is opened FROM the admin — this link
                    IS that trigger. target="_top" because admin.shopify.com
                    refuses to be framed and this route renders inside the
                    admin's app iframe. */}
                  {settings.shopifyScopesMissing && (
                    <s-banner
                      tone="warning"
                      heading="Approve updated permissions"
                    >
                      <s-paragraph>
                        Quadru needs permission to read your Shopify locations
                        and update inventory before sync can be turned on.
                      </s-paragraph>
                      {/* s-banner only takes a "secondary-actions" slot, and
                        only secondary/auto variants in it. */}
                      <s-button
                        slot="secondary-actions"
                        variant="secondary"
                        href={settings.reauthorizeUrl}
                        target="_top"
                      >
                        Review permissions
                      </s-button>
                    </s-banner>
                  )}
                  {settings.shopifyScopesUnavailable && (
                    <s-banner tone="warning">
                      <s-paragraph>
                        Couldn&rsquo;t check Quadru&rsquo;s Shopify permissions
                        just now. Reload this page before turning on sync.
                      </s-paragraph>
                    </s-banner>
                  )}
                </s-box>
                <s-switch
                  label="Sync inventory for linked products"
                  labelAccessibilityVisibility="exclusive"
                  {...(inventorySyncEnabled ? { checked: true } : {})}
                  disabled={inventorySyncDisabled}
                  onChange={(event) =>
                    inventorySyncFetcher.submit(
                      {
                        intent: "inventory-sync",
                        inventorySyncEnabled: String(
                          event.currentTarget.checked,
                        ),
                      },
                      { method: "post" },
                    )
                  }
                />
              </s-grid>
            </s-box>
            <s-divider />
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr auto"
                alignItems="center"
                gap="base"
              >
                <s-icon type="refresh" color="base" />
                <s-box>
                  <s-heading>Review and sync</s-heading>
                  <s-paragraph color="subdued">
                    {`See exactly which counts a sync would change: ${
                      inventoryAuthority === "SQUARE"
                        ? "Square's numbers written to Shopify"
                        : "Shopify's numbers written to Square"
                    } at your linked locations, then confirm. Nothing changes until you do. Confirming your first baseline unlocks automatic sync.`}
                  </s-paragraph>
                  <s-stack
                    direction="inline"
                    gap="small-200"
                    alignItems="center"
                  >
                    {/* A confirmed baseline runs as a durable job, so it survives
                      closing the modal or reloading — say so here, where the
                      merchant lands after a reload. */}
                    {syncJobActive && (
                      <>
                        <s-spinner
                          accessibilityLabel="Syncing inventory"
                          size="base"
                        />
                        <s-text color="subdued">
                          {syncJob?.message ??
                            "Syncing your confirmed baseline…"}
                        </s-text>
                      </>
                    )}
                    {settings.baselineConfirmedAt && (
                      <s-text color="subdued">
                        Baseline confirmed{" "}
                        <RelativeTime iso={settings.baselineConfirmedAt} />
                      </s-text>
                    )}
                    {settings.lastSyncAt && (
                      <s-text color="subdued">
                        Last sync activity:{" "}
                        {humanizeEnumValue(settings.lastSyncStatus ?? "")} ·{" "}
                        <RelativeTime iso={settings.lastSyncAt} /> ·{" "}
                        <s-link href="/app/activity">View activity</s-link>
                      </s-text>
                    )}
                  </s-stack>
                </s-box>
                <s-button
                  variant={baselineConfirmed ? "secondary" : "primary"}
                  disabled={
                    !canReviewSync ||
                    previewBusy ||
                    confirmBusy ||
                    syncJobActive
                  }
                  commandFor={REVIEW_SYNC_MODAL_ID}
                  command="--show"
                  onClick={() =>
                    // A fresh read on every open — a diff reviewed against
                    // stale numbers would make the confirmation meaningless.
                    previewFetcher.submit(
                      { intent: "preview-sync" },
                      { method: "post" },
                    )
                  }
                >
                  Review and sync
                </s-button>
              </s-grid>
            </s-box>
          </s-box>
        </s-section>

        <s-section heading="Resources">
          <s-box border="base" borderRadius="base">
            <s-box padding="small-100">
              <s-grid
                gridTemplateColumns="auto 1fr"
                alignItems="center"
                gap="base"
              >
                <s-icon type="payment" color="base" />
                <s-box>
                  <s-heading>Billing</s-heading>
                  <s-paragraph color="subdued">
                    {settings.billing.shopifyAppPricing
                      ? "Your Quadru plan, trial, and charges are managed securely through Shopify."
                      : `Quadru is $${settings.billing.monthlyPriceUsd} USD every 30 days after a ${settings.billing.trialDays}-day free trial. Your subscription and charges are managed securely through Shopify.`}
                  </s-paragraph>
                </s-box>
              </s-grid>
            </s-box>
            <s-divider />
            <s-clickable
              href="/app/activity"
              accessibilityLabel="View the sync activity log"
            >
              <s-box padding="small-100">
                <s-grid
                  gridTemplateColumns="auto 1fr auto"
                  alignItems="center"
                  gap="base"
                >
                  <s-icon type="clipboard-checklist" color="base" />
                  <s-box>
                    <s-heading>Activity log</s-heading>
                    <s-paragraph color="subdued">
                      Review what Quadru synced, skipped, or could not sync.
                    </s-paragraph>
                  </s-box>
                  <s-icon type="chevron-right" color="subdued" />
                </s-grid>
              </s-box>
            </s-clickable>
            <s-divider />
            <s-clickable
              href="https://quadruapp.com/terms"
              target="_blank"
              accessibilityLabel="Read our terms and conditions"
            >
              <s-box padding="small-100">
                <s-grid
                  gridTemplateColumns="auto 1fr auto"
                  alignItems="center"
                  gap="base"
                >
                  <s-icon type="note" color="base" />
                  <s-box>
                    <s-heading>Terms and Conditions</s-heading>
                    <s-paragraph color="subdued">
                      Read our terms and conditions.
                    </s-paragraph>
                  </s-box>
                  <s-icon type="chevron-right" color="subdued" />
                </s-grid>
              </s-box>
            </s-clickable>
          </s-box>
        </s-section>

        <SaveBar id={SYNC_SETTINGS_SAVE_BAR}>
          <button
            variant="primary"
            disabled={settingsSaving}
            onClick={() => {
              if (authorityDraft !== "SHOPIFY" && authorityDraft !== "SQUARE") {
                return;
              }
              setSaveRequested(true);
              inventoryAuthorityFetcher.submit(
                {
                  intent: "set-inventory-authority",
                  inventoryAuthority: authorityDraft,
                },
                { method: "post" },
              );
            }}
          ></button>
          <button onClick={() => setAuthorityDraft(savedAuthority)}></button>
        </SaveBar>

        <FooterHelp />
      </s-page>

      {/* The consent surface: a fresh two-sided read, the exact writes it
        implies, and one explicit confirmation. Declarative s-modal like the
        Home disconnect modal — shown/hidden by the buttons' commands, so no
        programmatic modal API is needed. */}
      <s-modal id={REVIEW_SYNC_MODAL_ID} heading="Review and sync">
        {previewBusy && (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-spinner accessibilityLabel="Reading inventory" size="base" />
            <s-text color="subdued">
              Reading current inventory from both platforms…
            </s-text>
          </s-stack>
        )}
        {!previewBusy && previewError && (
          <s-banner tone="critical">
            <s-paragraph>{previewError}</s-paragraph>
          </s-banner>
        )}
        {!previewBusy && preview && (
          <s-stack direction="block" gap="base">
            <s-paragraph>
              {preview.authority === "SHOPIFY"
                ? `Shopify's counts at ${shopifyLocationName} will be written to ${squareLocationName} in Square.`
                : `Square's counts at ${squareLocationName} will be written to ${shopifyLocationName} in Shopify.`}
            </s-paragraph>
            <s-paragraph color="subdued">
              {`${preview.total} linked ${
                preview.total === 1 ? "product" : "products"
              }: ${preview.willChange} will change, ${preview.inSync} already match${
                preview.skipped > 0
                  ? `, ${preview.skipped} skipped (no ${
                      preview.authority === "SHOPIFY" ? "Shopify" : "Square"
                    } stock at the linked location, left untouched)`
                  : ""
              }${
                preview.unsupportedFractional > 0
                  ? `, ${preview.unsupportedFractional} not supported (fractional units)`
                  : ""
              }.`}
            </s-paragraph>
            {preview.unsupportedFractional > 0 && (
              <s-banner
                heading={`${preview.unsupportedFractional} ${
                  preview.unsupportedFractional === 1
                    ? "product uses"
                    : "products use"
                } a fractional unit and won't sync`}
                tone="warning"
              >
                <s-paragraph>
                  {preview.unsupportedFractional === 1
                    ? "Shopify tracks inventory in whole numbers, so this product can’t be synced. Switch it to whole-unit tracking in Square to include it."
                    : "Shopify tracks inventory in whole numbers, so these products can’t be synced. Switch them to whole-unit tracking in Square to include them."}
                </s-paragraph>
                {preview.blocked.length > 0 && (
                  <s-unordered-list>
                    {preview.blocked.map((item, index) => (
                      <s-list-item key={`${item.sku ?? item.name}-${index}`}>
                        {item.sku ? `${item.name} (${item.sku})` : item.name}
                      </s-list-item>
                    ))}
                  </s-unordered-list>
                )}
                {preview.blockedTruncated && (
                  <s-paragraph color="subdued">
                    {`Showing the first ${preview.blocked.length} of ${preview.unsupportedFractional}.`}
                  </s-paragraph>
                )}
              </s-banner>
            )}
            {preview.changes.length > 0 && (
              // The component documents and honors "table"; the cast papers
              // over the stale typing, same as the Catalog table.
              <s-table variant={"table" as "auto"}>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Product</s-table-header>
                  <s-table-header listSlot="labeled">SKU</s-table-header>
                  <s-table-header listSlot="labeled" format="numeric">
                    Current
                  </s-table-header>
                  <s-table-header listSlot="labeled" format="numeric">
                    After sync
                  </s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {preview.changes.map((change, index) => (
                    <s-table-row key={`${change.sku ?? change.name}-${index}`}>
                      <s-table-cell>{change.name}</s-table-cell>
                      <s-table-cell>{change.sku ?? "—"}</s-table-cell>
                      <s-table-cell>{change.fromQty ?? "—"}</s-table-cell>
                      <s-table-cell>{change.toQty}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
            {preview.truncated && (
              <s-text color="subdued">
                {`Showing the first ${preview.changes.length} changes of ${preview.willChange}.`}
              </s-text>
            )}
            {confirmRejected && (
              <s-banner tone="warning">
                <s-paragraph>{confirmRejected}</s-paragraph>
              </s-banner>
            )}
            {/* The sync runs in a durable job now, so the modal reports the
              job's progress instead of blocking on the request. Closing the
              modal (or the page) doesn't cancel it — the run is durable and
              this view re-attaches to it on the next load. */}
            {syncJobActive && (
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-spinner accessibilityLabel="Syncing inventory" size="base" />
                <s-text color="subdued">
                  {syncJob?.message ??
                    "Syncing… you can close this and come back."}
                </s-text>
              </s-stack>
            )}
            {syncJobSucceeded && (
              <s-banner tone="success">
                <s-paragraph>
                  {`Baseline synced: ${
                    syncJob?.message ?? "sync finished"
                  } Automatic sync is now unlocked.`}
                </s-paragraph>
              </s-banner>
            )}
            {syncJobFailed && (
              <s-banner tone="critical">
                <s-paragraph>
                  {syncJob?.lastError ??
                    "The sync didn't finish. See the activity log in Settings → Resources, then review again."}
                </s-paragraph>
              </s-banner>
            )}
          </s-stack>
        )}
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={
            previewBusy ||
            confirmBusy ||
            !preview ||
            Boolean(confirmRejected) ||
            // One confirmed run at a time: while a job is queued, running, or has
            // just finished, this review is spent. The server refuses a second
            // confirm anyway (the review token is one-shot).
            Boolean(syncJobId)
          }
          loading={confirmBusy || syncJobActive}
          onClick={() =>
            // The token pins this confirm to the diff on screen; the server
            // rejects it if settings changed since or the review went stale, and
            // returns a job id rather than a finished sync.
            confirmFetcher.submit(
              {
                intent: "confirm-sync",
                confirmToken: preview?.confirmToken ?? "",
              },
              { method: "post" },
            )
          }
        >
          {preview && preview.willChange > 0
            ? `Sync ${preview.willChange} ${
                preview.willChange === 1 ? "product" : "products"
              } now`
            : "Confirm baseline"}
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={REVIEW_SYNC_MODAL_ID}
          command="--hide"
        >
          {syncJobSucceeded ? "Done" : "Cancel"}
        </s-button>
      </s-modal>
    </>
  );
}
