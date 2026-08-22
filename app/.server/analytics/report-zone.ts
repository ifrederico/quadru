// The shop's reporting identity for analytics: its IANA timezone (what "a
// day" means) and its currency (how money renders). Read from Shopify once
// and cached long — a shop's timezone changes approximately never, and when
// it does, the next cache miss picks it up.
//
// Two callers with different stakes:
//  - The ingest job WRITES day strings derived from this zone into durable
//    fact rows, so it must not run with a guessed zone — it propagates the
//    lookup failure and lets the durable job retry.
//  - The page loader only RESOLVES presets for display; it may fall back to
//    the last known answer (or UTC) rather than refuse to render.

import { runShopifyGraphqlRead } from "../shopify/call";
import type { AdminGraphqlClient } from "../shopify-products";
import type { ProviderCallSurface } from "../provider-call-policy";

export interface ReportZone {
  zone: string;
  currency: string;
}

const ZONE_QUERY = `#graphql
  query QuadruAnalyticsShopZone {
    shop {
      ianaTimezone
      currencyCode
    }
  }
`;

interface ZoneResponseBody {
  data?: {
    shop?: { ianaTimezone?: string | null; currencyCode?: string | null };
  };
  errors?: { message?: string }[];
}

// 24h: long because the answer is near-immutable, and the fallback path
// keeps serving the stale entry anyway when a refresh fails.
const ZONE_TTL_MS = 24 * 60 * 60 * 1000;
const zoneCache = new Map<string, { value: ReportZone; expiresAt: number }>();

export const FALLBACK_REPORT_ZONE: ReportZone = {
  zone: "UTC",
  currency: "USD",
};

/**
 * The shop's reporting zone + currency. Throws when Shopify cannot answer
 * AND nothing is cached — see the header for which callers may catch that.
 */
export async function getReportZone(
  shop: string,
  admin: AdminGraphqlClient,
  options: { surface?: ProviderCallSurface } = {},
): Promise<ReportZone> {
  const cached = zoneCache.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  try {
    const json = await runShopifyGraphqlRead<ZoneResponseBody>({
      admin,
      query: ZONE_QUERY,
      operation: "QuadruAnalyticsShopZone",
      shop,
      surface: options.surface ?? "INTERACTIVE",
      failureLabel: "Shopify report-zone lookup",
    });
    if (json.errors?.length) {
      throw new Error(
        `Shopify report-zone lookup failed: ${json.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join("; ")}`,
      );
    }
    const value: ReportZone = {
      zone: json.data?.shop?.ianaTimezone || FALLBACK_REPORT_ZONE.zone,
      currency: json.data?.shop?.currencyCode || FALLBACK_REPORT_ZONE.currency,
    };
    zoneCache.set(shop, { value, expiresAt: Date.now() + ZONE_TTL_MS });
    return value;
  } catch (error) {
    // A stale answer beats no answer: the zone is near-immutable, so an
    // expired entry is almost certainly still correct.
    if (cached) return cached.value;
    throw error;
  }
}
