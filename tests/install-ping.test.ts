import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import { notifyShopInstalled } from "../app/.server/install-ping";
import { classifyInstallation } from "../app/.server/teardown.server";

const SHOP = "new-customer.myshopify.com";
const URL = "https://ntfy.sh/secret-topic";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  process.env.QUADRU_INSTALL_PING_URL = URL;
  delete process.env.QUADRU_INSTALL_PING_IGNORE_SHOPS;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.QUADRU_INSTALL_PING_URL;
  delete process.env.QUADRU_INSTALL_PING_IGNORE_SHOPS;
});

describe("notifyShopInstalled", () => {
  it("POSTs the install to the configured webhook", async () => {
    await notifyShopInstalled(SHOP, "install");

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(URL);
    expect(init.method).toBe("POST");
    expect(init.headers.Title).toBe("New Quadru installation");
    // Plain text on purpose — no ntfy tag, so no client-side emoji rendering.
    expect(init.headers.Tags).toBeUndefined();
    // Native fetch rejects header characters outside the ByteString range.
    // Constructing Headers here prevents a permissive fetch mock from hiding
    // that production-only failure again.
    expect(() => new Headers(init.headers)).not.toThrow();
    expect(String(init.body)).toContain(SHOP);
    expect(String(init.body)).toContain("Billing: no active plan confirmed");
  });

  it("stays silent on re-auths — scope updates must not read as signups", async () => {
    await notifyShopInstalled(SHOP, "reauth");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does nothing when the URL is unset", async () => {
    delete process.env.QUADRU_INSTALL_PING_URL;
    await notifyShopInstalled(SHOP, "install");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("skips new-customer alerts for the operator's own shops", async () => {
    const infoLog = vi.spyOn(console, "log").mockImplementation(() => {});
    process.env.QUADRU_INSTALL_PING_IGNORE_SHOPS =
      "Te-Company.myshopify.com, other.myshopify.com";
    await notifyShopInstalled("example-store.myshopify.com", "install");

    expect(fetch).not.toHaveBeenCalled();
    expect(String(infoLog.mock.calls[0][0])).toContain("ignored-new-install");
    infoLog.mockRestore();
  });

  it("still reports reinstalls from ignored shops as lifecycle checks", async () => {
    process.env.QUADRU_INSTALL_PING_IGNORE_SHOPS =
      "Te-Company.myshopify.com, other.myshopify.com";
    await notifyShopInstalled("example-store.myshopify.com", "reinstall");

    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(init.headers.Title).toBe("Quadru reinstallation");
    expect(init.headers.Tags).toBeUndefined();
  });

  it("swallows endpoint failures — an install must never depend on the ping", async () => {
    (fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("down"));
    await expect(notifyShopInstalled(SHOP, "reinstall")).resolves.toBeUndefined();
  });

  it("logs a non-ok endpoint response instead of losing it silently", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response("nope", { status: 403 }),
    );

    await expect(notifyShopInstalled(SHOP, "install")).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(String(errorLog.mock.calls[0][0])).toContain("403");
    errorLog.mockRestore();
  });
});

describe("classifyInstallation", () => {
  const t0 = new Date("2026-07-01T00:00:00Z");
  const t1 = new Date("2026-07-02T00:00:00Z");
  const t2 = new Date("2026-07-03T00:00:00Z");

  it("no row is a first install", () => {
    expect(classifyInstallation(null)).toBe("install");
  });

  it("a live tombstone (currently uninstalled) is a reinstall", () => {
    expect(classifyInstallation({ installedAt: t0, uninstalledAt: t1 })).toBe(
      "reinstall",
    );
  });

  it("a SURVIVING tombstone from a past cycle is a plain re-auth", () => {
    // uninstalledAt deliberately outlives the reinstall; installedAt > it
    // marks the installation live. A scope-update re-auth here must not
    // keep pinging "reinstall" forever — the reported bug.
    expect(classifyInstallation({ installedAt: t2, uninstalledAt: t1 })).toBe(
      "reauth",
    );
  });

  it("no tombstone at all is a re-auth", () => {
    expect(classifyInstallation({ installedAt: t0, uninstalledAt: null })).toBe(
      "reauth",
    );
  });
});
