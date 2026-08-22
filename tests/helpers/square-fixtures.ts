import type { SquareConnection } from "@prisma/client";
import { encryptToken } from "../../app/.server/square/crypto";

// Shared fixtures for tests that drive the refresh engine
// (app/.server/square/refresh.ts) through the real client/catalog/
// merchant/inventory modules, with only `global.fetch` and Prisma mocked.

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

// A connection whose access token is comfortably outside the 7-day
// refresh-on-use window, so getSquareAccessToken never triggers a refresh
// unless a test deliberately overrides expiresAt.
export function makeSquareConnection(
  shop: string,
  overrides: Partial<SquareConnection> = {},
): SquareConnection {
  return {
    id: `conn-${shop}`,
    shop,
    merchantId: "merchant-1",
    merchantName: null,
    mainLocationId: null,
    accessToken: encryptToken("access-token"),
    refreshToken: encryptToken("refresh-token"),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ",
    catalogSyncedAt: null,
    authFailedAt: null,
    connectedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } satisfies SquareConnection;
}
