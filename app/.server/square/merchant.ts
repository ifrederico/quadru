import { INTERACTIVE_SQUARE_CALL, type SquareCallOptions } from "./call";
import { squareFetch } from "./client";

interface MerchantResponse {
  merchant?: {
    id: string;
    business_name?: string;
    main_location_id?: string;
  };
}

export interface SquareMerchant {
  merchantId: string;
  businessName: string | null;
  mainLocationId: string | null;
}

// Only reached from the OAuth completion loader, one redirect away from the
// merchant's browser: the interactive budget, not the background default.
export async function getMerchant(
  shop: string,
  options: SquareCallOptions = INTERACTIVE_SQUARE_CALL,
): Promise<SquareMerchant> {
  const data = await squareFetch<MerchantResponse>(
    shop,
    "/v2/merchants/me",
    {},
    options,
  );
  return {
    merchantId: data.merchant?.id ?? "",
    businessName: data.merchant?.business_name ?? null,
    mainLocationId: data.merchant?.main_location_id ?? null,
  };
}

interface LocationsResponse {
  locations?: Array<{
    id: string;
    name?: string;
    status?: string;
  }>;
}

export interface SquareLocation {
  id: string;
  name: string;
  status: string;
}

export async function listLocations(
  shop: string,
  options: SquareCallOptions = {},
): Promise<SquareLocation[]> {
  const data = await squareFetch<LocationsResponse>(
    shop,
    "/v2/locations",
    {},
    options,
  );
  return (data.locations ?? []).map((location) => ({
    id: location.id,
    name: location.name ?? location.id,
    status: location.status ?? "UNKNOWN",
  }));
}
