// What the gift-cards page's SERVER-RENDERED markup has to say. Each thing
// pinned here is a promise the page makes about money or permission, and each
// one is invisible in review:
//
//  1. a gate that is closed says WHICH gate, and no control that reaches a
//     provider is live while it is closed. A page that renders a working
//     Transfer button under an "awaiting approval" banner is worse than no
//     page at all;
//  2. the confirm step states the zero-balance consequence before the merchant
//     presses Transfer. The customer walks out with the physical card, and the
//     Shopify card they may still be holding is empty;
//  3. a stuck transfer offers both ways out — Resume and Roll back — because
//     recovery at the counter is a human decision, not a retry;
//  4. the history renders the masked code and a status badge. The full code
//     never exists on this page: the Shopify API exposes only the mask.
//
// The page renders through renderToStaticMarkup, so effects never run and this
// asserts exactly the server-rendered structure.

import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: vi.fn() },
}));
vi.mock("@shopify/app-bridge-react", () => ({
  useAppBridge: () => ({ toast: { show: vi.fn() } }),
}));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

// The route's client hooks, stubbed at the module boundary: the component is
// rendered directly rather than through a router.
//
// The four fetchers answer BY CALL ORDER — search, validate, execute,
// attention — because that is the order the component creates them and the
// order it keeps. `renderPage` reseeds the counter before every render.
const { loaderData, fetchers } = vi.hoisted(() => ({
  loaderData: { current: null as unknown },
  fetchers: { order: 0, data: [] as unknown[] },
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useLoaderData: () => loaderData.current,
    useRevalidator: () => ({ state: "idle", revalidate: vi.fn() }),
    useFetcher: () => ({
      state: "idle",
      data: fetchers.data[fetchers.order++],
      formData: null,
      submit: vi.fn(),
      reset: vi.fn(),
      Form: ({ children }: { children?: ReactNode }) =>
        createElement("form", null, children),
    }),
    useRouteError: () => null,
  };
});

import {
  GIFT_CARD_ZERO_BALANCE_WARNING,
  RECONNECT_BEFORE_GIFT_CARD_TRANSFERS,
} from "../app/lib/constants";
import GiftCards from "../app/routes/app.gift-cards";

const OPEN_GATES = {
  scopesReleased: true,
  shopifyReady: true,
  squareConnected: true,
  connectionUnhealthy: false,
  squareReady: true,
  transfersEnabled: true,
  reauthorizeUrl: "https://admin.shopify.com/store/demo/apps/quadru",
};

function transfer(overrides: Record<string, unknown> = {}) {
  return {
    id: "transfer-1",
    status: "COMPLETED",
    amountMinor: 2500,
    currencyCode: "USD",
    shopifyMaskedCode: "••••3f4c",
    shopifyLastCharacters: "3f4c",
    squareGanLast4: "9911",
    error: null,
    createdAt: "2026-07-20T10:00:00.000Z",
    completedAt: "2026-07-20T10:00:05.000Z",
    ...overrides,
  };
}

function giftCard(overrides: Record<string, unknown> = {}) {
  return {
    id: "gid://shopify/GiftCard/1",
    lastCharacters: "3f4c",
    maskedCode: "••••3f4c",
    enabled: true,
    balanceMinor: 2500,
    currencyCode: "USD",
    createdAt: "2026-07-01T10:00:00.000Z",
    ...overrides,
  };
}

function renderPage(
  overrides: Record<string, unknown> = {},
  fetcherData: {
    search?: unknown;
    validate?: unknown;
    execute?: unknown;
    attention?: unknown;
  } = {},
): string {
  loaderData.current = {
    ...OPEN_GATES,
    attention: [],
    recent: [],
    ...overrides,
  };
  fetchers.order = 0;
  fetchers.data = [
    fetcherData.search,
    fetcherData.validate,
    fetcherData.execute,
    fetcherData.attention,
  ];

  return renderToStaticMarkup(createElement(GiftCards));
}

function buttonTags(markup: string): string[] {
  return markup.match(/<s-button\b[^>]*>/g) ?? [];
}

describe("Gift cards gates", () => {
  it("says the app version lacks scopes and leaves no action live", () => {
    const markup = renderPage(
      {
        scopesReleased: false,
        shopifyReady: false,
        transfersEnabled: false,
        attention: [transfer({ status: "NEEDS_ATTENTION" })],
      },
      {
        search: { search: { ok: true, cards: [giftCard()] } },
        validate: {
          validation: {
            ok: true,
            card: giftCard(),
            ganLast4: "9911",
            clientToken: "token-1",
          },
        },
      },
    );

    expect(markup).toContain(
      "Gift card transfers are not available in this app version",
    );
    // Cancel is the one control that stays alive: it clears local state and
    // reaches no provider. Everything else must be dead while a gate is shut.
    // The test reads disabled="true" rather than the attribute's presence,
    // because React server-renders a false boolean prop as disabled="false".
    const tags = buttonTags(markup);
    const live = tags.filter(
      (tag) =>
        !tag.includes('disabled="true"') && !tag.includes('variant="tertiary"'),
    );
    expect(live).toEqual([]);
    // ...and the page really did render the controls: Search, Select, Resume,
    // Roll back and Transfer are all on this render.
    expect(tags.filter((tag) => tag.includes('disabled="true"'))).toHaveLength(
      5,
    );
  });

  it("offers the permission update once the scopes are released", () => {
    const markup = renderPage({
      scopesReleased: true,
      shopifyReady: false,
      transfersEnabled: false,
    });

    expect(markup).toContain(
      "Update the app&#x27;s permissions to enable gift card transfers.",
    );
    expect(markup).toContain(OPEN_GATES.reauthorizeUrl);
    expect(markup).toContain('target="_top"');
  });

  it("tells a connected shop with an old Square grant to reconnect", () => {
    const markup = renderPage({
      squareConnected: true,
      squareReady: false,
      transfersEnabled: false,
    });

    expect(markup).toContain(RECONNECT_BEFORE_GIFT_CARD_TRANSFERS);
    expect(markup).toContain('href="/app"');
  });

  it("asks an unconnected shop to connect Square instead of reconnecting", () => {
    const markup = renderPage({
      squareConnected: false,
      squareReady: false,
      transfersEnabled: false,
    });

    expect(markup).toContain("Square is not connected");
    expect(markup).not.toContain(RECONNECT_BEFORE_GIFT_CARD_TRANSFERS);
  });
});

describe("Gift cards confirm step", () => {
  it("states the zero-balance consequence before the Transfer button", () => {
    const markup = renderPage(
      {},
      {
        validate: {
          validation: {
            ok: true,
            card: giftCard(),
            ganLast4: "9911",
            clientToken: "token-1",
          },
        },
      },
    );

    expect(markup).toContain(GIFT_CARD_ZERO_BALANCE_WARNING);
    // Both sides of the move, so staff can read them back to the customer.
    expect(markup).toContain("••••3f4c");
    expect(markup).toContain("Square card ending 9911");
    expect(markup).toContain("Transfer</s-button>");
  });

  it("shows the refusal instead of the confirm step when validation fails", () => {
    const markup = renderPage(
      {},
      {
        validate: {
          validation: {
            ok: false,
            message: "This Square card is already active.",
          },
        },
      },
    );

    expect(markup).toContain("This Square card is already active.");
    expect(markup).not.toContain(GIFT_CARD_ZERO_BALANCE_WARNING);
  });
});

describe("Gift cards attention banner", () => {
  it("offers Resume and Roll back for a stuck transfer", () => {
    const markup = renderPage({
      attention: [
        transfer({
          status: "NEEDS_ATTENTION",
          error: "Square did not answer.",
        }),
      ],
    });

    expect(markup).toContain("These transfers need attention");
    expect(markup).toContain("Resume</s-button>");
    expect(markup).toContain("Roll back</s-button>");
    expect(markup).toContain("Square did not answer.");
    expect(markup).toContain("Needs attention</s-badge>");
  });

  it("does not offer Roll back while a stale transfer is still PENDING", () => {
    const markup = renderPage({
      attention: [transfer({ status: "PENDING" })],
    });

    expect(markup).toContain("Resume</s-button>");
    expect(markup).not.toContain("Roll back</s-button>");
  });
});

describe("Gift cards recent transfers", () => {
  it("renders the masked code and a status badge per row", () => {
    const markup = renderPage({
      recent: [
        transfer(),
        transfer({ id: "transfer-2", status: "ROLLED_BACK" }),
      ],
    });

    expect(markup).toContain("••••3f4c");
    expect(markup).toContain("Ending 9911");
    expect(markup).toContain('<s-badge tone="success">Complete</s-badge>');
    expect(markup).toContain('<s-badge tone="critical">Rolled back</s-badge>');
    expect(markup).toContain("$25.00");
    // The full card code has no source on this page — Shopify exposes only the
    // mask — so the table can never leak one.
    expect(markup).not.toContain("gid://shopify/GiftCard");
  });

  it("says so plainly when the shop has never transferred", () => {
    const markup = renderPage();

    expect(markup).toContain("No transfers yet.");
  });
});
