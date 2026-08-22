import prisma from "../db.server";
import {
  lockShopLifecycle,
  SHOP_LIFECYCLE_TRANSACTION_OPTIONS,
} from "./shop-lifecycle-lock";
import type { ShopifyBillingAccess } from "./shopify/app-pricing";

const CUSTOMER_PLAN_HANDLE = "quadru-monthly";
const PING_TIMEOUT_MS = 5_000;

type BillingPingKind = "trial" | "monthly";

interface BillingPingClaim {
  kind: BillingPingKind;
  planHandle: string;
  trialEndsAt: Date | null;
}

function parsedTrialEnd(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Record one definitive Shopify billing answer. Claim one trial alert and one
 * monthly alert for each active monthly-plan generation.
 */
export async function recordConfirmedBillingAccess(
  shop: string,
  access: ShopifyBillingAccess,
  options: { claimNotification: boolean; now?: Date } = {
    claimNotification: false,
  },
): Promise<BillingPingClaim | null> {
  // A stale positive is useful for availability, but it is not a new Shopify
  // confirmation. Never let an outage create or re-arm a customer alert.
  if (access.stale) return null;

  const now = options.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    await lockShopLifecycle(tx, shop);
    const current = await tx.shopBillingState.findUnique({ where: { shop } });

    if (!access.hasAccess || !access.planHandle) {
      await tx.shopBillingState.upsert({
        where: { shop },
        create: {
          shop,
          active: false,
          planHandle: null,
          trialEndsAt: null,
          activationGeneration: 0,
          trialNotifiedGeneration: 0,
          monthlyNotifiedGeneration: 0,
          lastConfirmedAt: now,
        },
        update: {
          active: false,
          planHandle: null,
          trialEndsAt: null,
          lastConfirmedAt: now,
        },
      });
      return null;
    }

    const planHandle = access.planHandle.trim().toLowerCase();
    const trialEndsAt = parsedTrialEnd(access.trialEndsAt);
    const newActivation =
      !current?.active || current.planHandle?.toLowerCase() !== planHandle;
    const activationGeneration =
      (current?.activationGeneration ?? 0) + (newActivation ? 1 : 0);
    const kind: BillingPingKind =
      trialEndsAt && trialEndsAt.getTime() > now.getTime()
        ? "trial"
        : "monthly";
    const notifiedGeneration =
      kind === "trial"
        ? (current?.trialNotifiedGeneration ?? 0)
        : (current?.monthlyNotifiedGeneration ?? 0);
    const shouldNotify =
      options.claimNotification &&
      planHandle === CUSTOMER_PLAN_HANDLE &&
      activationGeneration > notifiedGeneration;
    const trialNotifiedGeneration =
      shouldNotify && kind === "trial"
        ? activationGeneration
        : (current?.trialNotifiedGeneration ?? 0);
    const monthlyNotifiedGeneration =
      shouldNotify && kind === "monthly"
        ? activationGeneration
        : (current?.monthlyNotifiedGeneration ?? 0);

    await tx.shopBillingState.upsert({
      where: { shop },
      create: {
        shop,
        active: true,
        planHandle,
        trialEndsAt,
        activationGeneration,
        trialNotifiedGeneration,
        monthlyNotifiedGeneration,
        lastConfirmedAt: now,
      },
      update: {
        active: true,
        planHandle,
        trialEndsAt,
        activationGeneration,
        trialNotifiedGeneration,
        monthlyNotifiedGeneration,
        lastConfirmedAt: now,
      },
    });

    if (!shouldNotify) return null;
    return {
      kind,
      planHandle,
      trialEndsAt,
    };
  }, SHOP_LIFECYCLE_TRANSACTION_OPTIONS);
}

/** Record Shopify's answer and send one best-effort customer billing alert. */
export async function notifyConfirmedBillingAccess(
  shop: string,
  access: ShopifyBillingAccess,
): Promise<void> {
  const url = process.env.QUADRU_INSTALL_PING_URL?.trim();
  const claim = await recordConfirmedBillingAccess(shop, access, {
    claimNotification: Boolean(url),
  });
  if (!url || !claim) return;

  const title =
    claim.kind === "trial" ? "Quadru trial started" : "Quadru monthly plan active";
  const trialText = claim.trialEndsAt
    ? ` Trial ends ${claim.trialEndsAt.toISOString()}.`
    : "";

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Title: title },
      body: `${shop} activated ${claim.planHandle}.${trialText}`,
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`endpoint answered HTTP ${response.status}`);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "billing-ping",
        level: "warn",
        event: "ping-failed",
        shop,
        planHandle: claim.planHandle,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
