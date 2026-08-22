import { beforeEach, vi } from "vitest";

// Set every env var the modules under test read at import time or per-call,
// BEFORE any test file imports them. Vitest loads setupFiles before test
// modules, so this runs first.
// shopifyApp() (constructed at import time by app/shopify.server.ts) throws
// synchronously without these — and Phase C's sync engine imports
// `unauthenticated` from shopify.server at module scope, so any test file
// that reaches it transitively (even one that never calls unauthenticated.admin)
// needs shopifyApp() to construct successfully.
process.env.SHOPIFY_API_KEY = "test-shopify-api-key";
process.env.SHOPIFY_API_SECRET = "test-shopify-api-secret";
process.env.SQUARE_STATE_SECRET = "test-state-secret";
// 64 hex chars = 32 bytes, required by app/.server/square/crypto.ts.
process.env.SQUARE_TOKEN_ENCRYPTION_KEY =
  "133ae5545ef3d742041b8c329e4398d13987d94896c58a8da3435badc1f0d364";
// Shopify session tokens are encrypted at rest under their own key
// (app/.server/shopify/session-crypto.ts). Set here so every suite that
// constructs shopifyApp() exercises the ENCRYPTED session path, and so none of
// them print the missing-key warning. Distinct material from the Square key
// above: the two are deliberately independent.
process.env.SHOPIFY_SESSION_ENCRYPTION_KEY =
  "6f2b7c4a1d8e5039bca47e16d2f80b53c9a6e4712d05f8ab36ce9147d2b0a85f";
process.env.SQUARE_APPLICATION_ID = "test-application-id";
process.env.SQUARE_APPLICATION_SECRET = "test-application-secret";
process.env.SHOPIFY_APP_URL = "https://example-app.myshopify.io";
// Pinned to the production handle every URL assertion in the suite expects.
// The developer's .env legitimately carries quadru-dev (the Square OAuth
// completion redirect needs the DEV app handle when testing against the dev
// store), and without this pin that value leaks into the suite and fails the
// redirect assertions.
process.env.SHOPIFY_APP_HANDLE = "quadru";
process.env.SQUARE_REDIRECT_URL = "https://example-app.myshopify.io/square/callback";
process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = "test-webhook-signature-key";
process.env.SQUARE_WEBHOOK_NOTIFICATION_URL =
  "https://example-app.myshopify.io/webhooks/square";
// Deliberately NOT setting INVENTORY_SYNC_WRITES_ENABLED: the deployment-wide
// inventory-write gate it named was removed once the durability work shipped
// (to-do.md C0.1), and the suite must not quietly re-create it. Leaving it
// unset is what makes tests/inventory-write-gates.test.ts meaningful: those tests
// prove writes happen with no such variable in the environment, so they fail
// the moment any gate on it comes back.
//
// Deliberately NOT setting SQUARE_ENVIRONMENT: tests assume the production
// Square base URL (https://connect.squareup.com).

// Every test file that mocks Prisma or fetch relies on a clean slate between
// tests: wipe call history AND revert any test-local mockResolvedValue/
// mockImplementation overrides back to the base implementation each mock was
// created with (Vitest's resetAllMocks — unlike Jest's — restores the
// original `vi.fn(impl)` function rather than replacing it with a no-op), so
// one test's overrides can never leak into the next.
beforeEach(() => {
  vi.resetAllMocks();
});
