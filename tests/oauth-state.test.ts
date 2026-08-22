import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";
import { installOAuthStateStore } from "./helpers/oauth-state-store";

// The Square OAuth state is TWO gates layered together
// (app/.server/square/oauth.ts, to-do.md V9.2):
//   1. verifySignedState — a signed, expiring CSRF token (pure crypto, no DB)
//      that survives the top-level breakout from the Shopify admin iframe
//      without cookies.
//   2. a server-side single-use nonce — createAuthorizationState persists the
//      HASH of a random nonce bound to the initiating shop/session, and
//      consumeAuthorizationState consumes it EXACTLY ONCE and returns the
//      server-stored binding. This is the fix for the account-linking CSRF: a
//      replayed or attacker-substituted state can never relink a victim's
//      Square account onto another shop.

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  buildAuthorizeUrl,
  consumeAuthorizationState,
  createAuthorizationState,
  verifySignedState,
} from "../app/.server/square/oauth";

const db = prisma as unknown as PrismaMock;

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

beforeEach(() => {
  installOAuthStateStore(db);
});

// Sign a payload with the SAME secret the module uses, so a test can forge a
// validly-signed-but-otherwise-crafted state (env is set in tests/setup.ts).
function signPayload(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", process.env.SQUARE_STATE_SECRET as string)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

describe("verifySignedState (signature + expiry gate)", () => {
  it("round-trips: recovers the shop and nonce a fresh state encodes", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });

    const decoded = verifySignedState(state);

    expect(decoded?.shop).toBe(SHOP_A);
    expect(typeof decoded?.nonce).toBe("string");
    expect(typeof decoded?.exp).toBe("number");
  });

  it("rejects a state whose exp has passed", async () => {
    vi.useFakeTimers();
    try {
      const state = await createAuthorizationState({
        shop: SHOP_A,
        sessionId: "session-a",
      });

      // STATE_TTL_MS is 10 minutes; advance just past it.
      vi.advanceTimersByTime(10 * 60 * 1000 + 1);

      expect(verifySignedState(state)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a state with a tampered payload", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });
    const dotIndex = state.lastIndexOf(".");
    const payload = state.slice(0, dotIndex);
    const signature = state.slice(dotIndex + 1);

    const lastChar = payload.at(-1);
    const replacement = lastChar === "A" ? "B" : "A";
    const tamperedPayload = payload.slice(0, -1) + replacement;

    expect(verifySignedState(`${tamperedPayload}.${signature}`)).toBeNull();
  });

  it("rejects a state with a tampered signature", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });
    const dotIndex = state.lastIndexOf(".");
    const payload = state.slice(0, dotIndex);
    const signature = state.slice(dotIndex + 1);

    const lastChar = signature.at(-1);
    const replacement = lastChar === "A" ? "B" : "A";
    const tamperedSignature = signature.slice(0, -1) + replacement;

    expect(verifySignedState(`${payload}.${tamperedSignature}`)).toBeNull();
  });

  it("rejects garbage with no dot separator", () => {
    expect(verifySignedState("not-a-valid-state-token")).toBeNull();
  });

  it("rejects an empty string", () => {
    expect(verifySignedState("")).toBeNull();
  });
});

describe("createAuthorizationState (persist single-use nonce)", () => {
  it("stores only the HASH of the nonce, never the raw nonce", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
      userId: "user-1",
      returnPath: "/app",
    });

    const rawNonce = verifySignedState(state)?.nonce as string;
    const createArg = db.squareOAuthState.create.mock.calls[0][0].data;

    // The raw nonce lives only in the state token handed to the browser.
    expect(createArg.nonceHash).not.toBe(rawNonce);
    expect(createArg.nonceHash).toBe(
      crypto.createHash("sha256").update(rawNonce).digest("base64url"),
    );
    // The binding is captured server-side.
    expect(createArg.shop).toBe(SHOP_A);
    expect(createArg.sessionId).toBe("session-a");
    expect(createArg.userId).toBe("user-1");
    expect(createArg.returnPath).toBe("/app");
  });

  // The prune is fired detached and its failure is invisible by construction —
  // nothing awaits it and nothing surfaces it. The one line it writes is the
  // whole signal, so it is structured (selectable by level) and carries the
  // stack: a prune that fails says nothing about WHERE unless it does.
  it("reports a failed detached prune as one structured line, stack included", async () => {
    const boom = new Error("deleteMany blew up");
    db.squareOAuthState.deleteMany.mockRejectedValueOnce(boom);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    try {
      await createAuthorizationState({ shop: SHOP_A, sessionId: "session-a" });
      // Detached: let the rejection's .catch run before asserting on it.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(consoleError).toHaveBeenCalledTimes(1);
      const line = JSON.parse(consoleError.mock.calls[0][0] as string);
      expect(line).toMatchObject({
        type: "square-oauth",
        level: "error",
        event: "state-prune-failed",
      });
      expect(line.stack).toBe(boom.stack);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("consumeAuthorizationState (single-use + binding)", () => {
  it("happy path: consumes once and returns the server-stored binding", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
      userId: "user-1",
    });

    const result = await consumeAuthorizationState(state);

    expect(result).toEqual({
      shop: SHOP_A,
      sessionId: "session-a",
      userId: "user-1",
      returnPath: null,
    });
  });

  it("rejects a replayed state — the second presentation consumes nothing", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });

    const first = await consumeAuthorizationState(state);
    const second = await consumeAuthorizationState(state);

    expect(first?.shop).toBe(SHOP_A);
    expect(second).toBeNull();
  });

  it("rejects an expired state even though the row still exists", async () => {
    vi.useFakeTimers();
    try {
      const state = await createAuthorizationState({
        shop: SHOP_A,
        sessionId: "session-a",
      });
      vi.advanceTimersByTime(10 * 60 * 1000 + 1);

      expect(await consumeAuthorizationState(state)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a tampered state without touching the row", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });
    const dotIndex = state.lastIndexOf(".");
    const payload = state.slice(0, dotIndex);
    const lastChar = payload.at(-1);
    const replacement = lastChar === "A" ? "B" : "A";
    const tampered = `${payload.slice(0, -1) + replacement}${state.slice(dotIndex)}`;

    expect(await consumeAuthorizationState(tampered)).toBeNull();
    // The signature gate fails first — the nonce is never even looked up.
    expect(db.squareOAuthState.updateMany).not.toHaveBeenCalled();
  });

  it("a nonce minted for shop A cannot complete a link for shop B", async () => {
    const stateA = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });
    const decoded = verifySignedState(stateA)!;

    // (1) Re-pointing the signed payload at shop B breaks the HMAC, so the
    //     attacker cannot even present a state that CLAIMS shop B.
    const forgedUnsigned = Buffer.from(
      JSON.stringify({ shop: SHOP_B, nonce: decoded.nonce, exp: decoded.exp }),
    ).toString("base64url");
    const forged = `${forgedUnsigned}.${stateA.slice(stateA.lastIndexOf(".") + 1)}`;
    expect(await consumeAuthorizationState(forged)).toBeNull();

    // (2) Even a validly-signed payload claiming shop B (forged with the
    //     server secret) is rejected: the stored row is bound to shop A, and
    //     the callback trusts the ROW, never the payload.
    const signedForB = signPayload({
      shop: SHOP_B,
      nonce: decoded.nonce,
      exp: decoded.exp,
    });
    expect(await consumeAuthorizationState(signedForB)).toBeNull();

    // (3) The genuine state still only ever links shop A.
    expect((await consumeAuthorizationState(stateA))?.shop).toBe(SHOP_A);
  });

  it("a concurrent double-callback consumes the nonce exactly once", async () => {
    const state = await createAuthorizationState({
      shop: SHOP_A,
      sessionId: "session-a",
    });

    const [a, b] = await Promise.all([
      consumeAuthorizationState(state),
      consumeAuthorizationState(state),
    ]);

    // Exactly one caller wins; the other sees zero matched rows.
    const winners = [a, b].filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.shop).toBe(SHOP_A);
  });

  it("rejects a state whose nonce was never stored (forged out of thin air)", async () => {
    // A validly-signed payload with a random nonce that no create ever wrote.
    const forged = signPayload({
      shop: SHOP_A,
      nonce: crypto.randomBytes(32).toString("base64url"),
      exp: Date.now() + 60_000,
    });

    expect(await consumeAuthorizationState(forged)).toBeNull();
  });
});

describe("buildAuthorizeUrl", () => {
  it("includes the configured Square redirect URL and a consumable state", async () => {
    const authorizeUrl = new URL(
      await buildAuthorizeUrl({ shop: SHOP_A, sessionId: "session-a" }),
    );

    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(
      process.env.SQUARE_REDIRECT_URL,
    );
    expect(authorizeUrl.searchParams.get("client_id")).toBe(
      process.env.SQUARE_APPLICATION_ID,
    );

    const state = authorizeUrl.searchParams.get("state") ?? "";
    expect((await consumeAuthorizationState(state))?.shop).toBe(SHOP_A);
  });
});
