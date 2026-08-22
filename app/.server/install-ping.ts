// Operator ping on a new Shopify app relationship. Installation is permission
// approval, not billing approval, so this message never calls the shop a trial
// or a customer. Fires a plain HTTP POST to an operator-configured
// webhook (an ntfy.sh topic works out of the box: subscribe to a secret
// topic in their app and set QUADRU_INSTALL_PING_URL to
// https://ntfy.sh/<topic>). Unset, the whole feature is off.
//
// Deliberately fire-and-forget from afterAuth: an install must NEVER fail,
// slow down, or leak an error because a notification endpoint is down. Five
// second cap, every failure swallowed into one log line.

import type { InstallationKind } from "./teardown.server";

const PING_TIMEOUT_MS = 5_000;

function ignoredShops(): Set<string> {
  return new Set(
    (process.env.QUADRU_INSTALL_PING_IGNORE_SHOPS ?? "")
      .split(",")
      .map((shop) => shop.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Fire the operator ping for a fresh install or a reinstall. Re-auths are
 *  routine (scope updates, token cycles) and stay silent. Never throws. */
export async function notifyShopInstalled(
  shop: string,
  kind: InstallationKind,
): Promise<void> {
  const url = process.env.QUADRU_INSTALL_PING_URL;
  if (!url || kind === "reauth") return;
  if (kind === "install" && ignoredShops().has(shop.toLowerCase())) {
    console.log(
      JSON.stringify({
        type: "install-ping",
        level: "info",
        event: "ping-skipped",
        shop,
        kind,
        reason: "ignored-new-install",
      }),
    );
    return;
  }

  // Plain-text notification on purpose: no emoji and no ntfy tag rendering,
  // so the message reads identically on every client. Header values passed
  // through Node/undici must be ByteString-compatible anyway.
  const title =
    kind === "install" ? "New Quadru installation" : "Quadru reinstallation";
  const action = kind === "install" ? "installed" : "reinstalled";
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Title: title,
      },
      body: `${shop} ${action} Quadru. Billing: no active plan confirmed.`,
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!response.ok) {
      // A 4xx/5xx resolves fetch normally — without this, a misconfigured
      // endpoint loses notifications with no diagnostic at all.
      throw new Error(`endpoint answered HTTP ${response.status}`);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "install-ping",
        level: "warn",
        event: "ping-failed",
        shop,
        kind,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
