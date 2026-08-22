import type { AdminGraphqlClient } from "../shopify-products";
import { runShopifyGraphqlRead } from "./call";

// Shopify's side of the inventory sync mapping (app/routes/app.settings.tsx
// pairs one of these with a SquareLocation). Read-only here; nothing in this
// module writes to Shopify.

export interface ShopifyLocation {
  id: string;
  name: string;
  isActive: boolean;
  fulfillsOnlineOrders: boolean;
}

// The mapping requires read_inventory/write_inventory/read_locations, which
// existing installs won't have granted yet. The Settings loader catches this
// and renders a scopes banner instead of the page crashing.
export class ShopifyInventoryScopeError extends Error {
  constructor() {
    super("Quadru needs permission to read Shopify locations");
    this.name = "ShopifyInventoryScopeError";
  }
}

interface GraphqlErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

// Same check as import-from-square.ts's isAccessDeniedError, duplicated
// locally so this module has no dependency on the import flow.
function isAccessDeniedError(errors: GraphqlErrorEntry[] | undefined): boolean {
  return (errors ?? []).some(
    (error) =>
      error.extensions?.code === "ACCESS_DENIED" ||
      /ACCESS_DENIED/i.test(error.message ?? ""),
  );
}

const LOCATIONS_QUERY = `#graphql
  query QuadruShopifyLocations {
    locations(first: 50) {
      nodes {
        id
        name
        isActive
        fulfillsOnlineOrders
      }
    }
  }
`;

interface LocationsResponseBody {
  data?: {
    locations?: { nodes?: ShopifyLocation[] } | null;
  };
  errors?: GraphqlErrorEntry[];
}

// Locations that fulfill online orders sort first (the ones a merchant is
// most likely to map inventory sync to), then alphabetically; inactive
// locations are dropped entirely since Shopify won't hold stock there.
function sortLocations(locations: ShopifyLocation[]): ShopifyLocation[] {
  return [...locations].sort((a, b) => {
    if (a.fulfillsOnlineOrders !== b.fulfillsOnlineOrders) {
      return a.fulfillsOnlineOrders ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
}

export async function fetchShopifyLocations(
  admin: AdminGraphqlClient,
): Promise<ShopifyLocation[]> {
  // The Settings loader awaits this, so it runs on the INTERACTIVE surface:
  // bounded by a per-attempt deadline and structurally incapable of sitting the
  // merchant through a long provider backoff. A read never double-applies, so
  // the shared policy (to-do.md P2-9.3) is free to reschedule a top-level
  // THROTTLED (which Shopify reports over an HTTP 200) from
  // extensions.cost.throttleStatus and resend. Anything that never produced a
  // parseable body still throws, which is what raises the scopes/error banner.
  const json = await runShopifyGraphqlRead<LocationsResponseBody>({
    admin,
    query: LOCATIONS_QUERY,
    operation: "locations",
    surface: "INTERACTIVE",
    failureLabel: "Shopify location lookup",
  });
  if (isAccessDeniedError(json.errors)) {
    throw new ShopifyInventoryScopeError();
  }
  if (json.errors?.length) {
    throw new Error(
      `Shopify location lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }

  const nodes = json.data?.locations?.nodes ?? [];
  return sortLocations(nodes.filter((location) => location.isActive));
}
