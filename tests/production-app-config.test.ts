// -----------------------------------------------------------------------
// The production Shopify app config, checked against the code (to-do.md
// P1-3.2b).
//
// An audit found FIVE different scope strings in this repository and its
// deployments: shopify.app.production.toml, the two dev TOMLs, .env.example and
// the operator's own .env. Nothing failed, because nothing compared them — the
// released app version silently decided what merchants actually granted while
// the runtime asked for something else.
//
// So shopify.app.production.toml is now the single source of truth for what the
// release declares, app/.server/shopify/access-scopes.ts is the single source of
// truth for what the code requires, and this file asserts they are the same
// thing, as exact SETS rather than substrings: a superset is an approval prompt
// for a permission nothing uses, and a subset is a feature that fails at
// runtime.
//
// The route <-> subscription checks run in BOTH directions on purpose. The
// forward one ("every declared uri has a route") catches a subscription
// pointing at a 404. The reverse one ("every webhook route has a
// subscription") is the one that would have caught P1-3 itself:
// webhooks.inventory_levels.update.tsx shipped, was wired into flatRoutes, was
// tested, and production never sent it a single delivery because no
// subscription declared the topic.
// -----------------------------------------------------------------------
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";

import {
  CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES,
  CANONICAL_SHOPIFY_SCOPES,
  REQUIRED_SHOPIFY_SCOPES,
} from "../app/.server/shopify/access-scopes";
import {
  compareReleasedVersion,
  expectedReleasedVersion,
  topicToEnum,
} from "../scripts/released-app-version-audit";

const REPO_ROOT = join(__dirname, "..");
const ROUTES_DIR = join(REPO_ROOT, "app", "routes");

interface WebhookSubscription {
  uri?: string;
  topics?: string[];
  compliance_topics?: string[];
}

interface AppConfig {
  client_id?: string;
  access_scopes?: { scopes?: string; optional_scopes?: string[] };
  webhooks?: { api_version?: string; subscriptions?: WebhookSubscription[] };
}

function readAppConfig(file: string): AppConfig {
  return parse(readFileSync(join(REPO_ROOT, file), "utf8")) as AppConfig;
}

const production = readAppConfig("shopify.app.production.toml");
const subscriptions = production.webhooks?.subscriptions ?? [];

/** flatRoutes maps app/routes/webhooks.a.b.tsx to /webhooks/a/b, so a declared
 *  uri maps back to exactly one filename stem. */
function routeStemForUri(uri: string): string {
  return uri.replace(/^\//, "").split("/").join(".");
}

const routeFiles = readdirSync(ROUTES_DIR).filter(
  (file) => file.startsWith("webhooks.") && /\.tsx?$/.test(file),
);

describe("shopify.app.production.toml — access scopes", () => {
  it("declares exactly the scopes the code requires", () => {
    const declared = (production.access_scopes?.scopes ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean);

    expect(new Set(declared)).toEqual(new Set(REQUIRED_SHOPIFY_SCOPES));
    // Order and spelling too: SCOPES, the TOML and the module are compared as
    // strings by operators reading a diff, so keep them literally identical.
    expect(production.access_scopes?.scopes).toBe(CANONICAL_SHOPIFY_SCOPES);
  });

  it("requests no optional scopes at all", () => {
    // Empty on purpose, and the emptiness is a FINDING rather than a default.
    // read_orders lived here until 2026-07-28. An optional scope is granted
    // neither at install nor across a reinstall: it has to be asked for
    // separately from inside the app, and Shopify silently drops it every time
    // the app is reinstalled. The pilot shop granted it on 2026-07-26, was
    // reinstalled that night, and lost it with nothing telling anyone — the
    // Analytics page went on saying "pending approval" for two days. So
    // read_orders moved into access_scopes.scopes, where managed installation
    // prompts for it and it survives a reinstall. Anything added back here has
    // to answer that failure first.
    expect(production.access_scopes?.optional_scopes ?? []).toEqual([]);
  });

  it("asks for no scope the code never reads", () => {
    // read_publications / read_markets lived in the dev configs long after the
    // last line of code that used them was deleted.
    const declared = new Set(
      (production.access_scopes?.scopes ?? "").split(","),
    );
    expect(declared.has("read_publications")).toBe(false);
    expect(declared.has("read_markets")).toBe(false);
  });

  it("keeps .env.example's SCOPES equal to the canonical list", () => {
    const envExample = readFileSync(join(REPO_ROOT, ".env.example"), "utf8");
    const line = envExample
      .split("\n")
      .find((entry) => entry.startsWith("SCOPES="));

    expect(line).toBe(`SCOPES=${CANONICAL_SHOPIFY_SCOPES}`);
  });

  it("keeps the gitignored local .env's SCOPES canonical too, when one exists", () => {
    // The local .env is exactly the file whose drift this guard exists for —
    // the July 2026 incident was a developer .env still requesting scopes the
    // code had deliberately dropped. It is gitignored, so this test sees it
    // only on developer machines (CI checkouts have none and skip through),
    // which is the right place: the developer with the drifted file is the
    // one whose `pnpm test` should fail.
    const envPath = join(REPO_ROOT, ".env");
    if (!existsSync(envPath)) return;

    const line = readFileSync(envPath, "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("SCOPES="));
    if (line === undefined) return; // SCOPES unset falls back to code defaults

    expect(line).toBe(`SCOPES=${CANONICAL_SHOPIFY_SCOPES}`);
  });
});

describe("shopify.app.production.toml — webhook subscriptions", () => {
  it("declares exactly the non-compliance topics the app handles", () => {
    const topics = subscriptions.flatMap(
      (subscription) => subscription.topics ?? [],
    );

    expect(new Set(topics)).toEqual(
      new Set([
        "app/uninstalled",
        "app/scopes_update",
        "products/update",
        "products/delete",
        // The inventory feature's own topic. Without this declaration the
        // route exists and receives nothing, which is exactly the P1-3 bug.
        "inventory_levels/update",
      ]),
    );
    // Every topic declared once: a duplicate would register two subscriptions
    // for the same event and double every delivery.
    expect(topics).toHaveLength(new Set(topics).size);
  });

  it("declares exactly the mandatory compliance topics", () => {
    const complianceTopics = subscriptions.flatMap(
      (subscription) => subscription.compliance_topics ?? [],
    );

    expect(new Set(complianceTopics)).toEqual(
      new Set([
        "customers/data_request",
        "customers/redact",
        "shop/redact",
      ]),
    );
  });

  it("points every declared uri at a route that exists", () => {
    for (const subscription of subscriptions) {
      const uri = subscription.uri;
      expect(uri).toBeTruthy();
      const stem = routeStemForUri(uri as string);
      const matches = routeFiles.filter(
        (file) => file === `${stem}.ts` || file === `${stem}.tsx`,
      );
      expect(
        matches,
        `no app/routes file handles the declared webhook uri ${uri}`,
      ).toHaveLength(1);
    }
  });

  it("declares a subscription for every webhook route the app ships", () => {
    // The reverse check, and the one that catches "route shipped,
    // subscription never declared". Square's webhook is excluded because
    // Square delivers to it through Square's own configuration, not
    // Shopify's; the compliance routes are excluded because they are declared
    // with compliance_topics rather than an app-specific topic.
    const externallyConfigured = new Set([
      "webhooks.square.ts",
      "webhooks.customer_redact.ts",
      "webhooks.shop_redact.ts",
    ]);
    const declaredStems = new Set(
      subscriptions
        .filter((subscription) => (subscription.topics ?? []).length > 0)
        .map((subscription) => routeStemForUri(subscription.uri as string)),
    );

    for (const file of routeFiles) {
      if (externallyConfigured.has(file)) continue;
      const stem = file.replace(/\.tsx?$/, "");
      expect(
        declaredStems.has(stem),
        `app/routes/${file} handles a Shopify webhook that shopify.app.production.toml never subscribes to`,
      ).toBe(true);
    }
  });

  it("pins one api_version for every subscription", () => {
    expect(production.webhooks?.api_version).toBe("2026-07");
  });
});

describe("every shopify.app*.toml in the tree agrees with production", () => {
  // The hole the previous tests left: they proved ONE file agrees with the
  // code, while `shopify app deploy` without `--config` releases whichever
  // file the CLI currently defaults to. An audit found a `shopify.app.toml`
  // carrying production's client_id with three fewer scopes and no
  // inventory_levels/update subscription — one absent-minded deploy from that
  // tree would have revoked read_inventory/write_inventory/read_locations on
  // every installed shop and silently stopped inventory webhooks.
  //
  // The gitignored working configs (shopify.app.toml, shopify.app.dev.toml)
  // are deliberately INCLUDED when they exist. They are absent in CI, so this
  // is a local-only guard there — but local is exactly where the dangerous
  // deploy is typed, so that is where the assertion has to fire.
  const configFiles = readdirSync(REPO_ROOT)
    .filter((file) => /^shopify\.app\..*toml(\.example)?$/.test(file))
    .sort();

  const productionTopics = new Set(
    subscriptions.flatMap((subscription) => subscription.topics ?? []),
  );
  const productionComplianceTopics = new Set(
    subscriptions.flatMap((subscription) => subscription.compliance_topics ?? []),
  );

  it("finds the configs it is supposed to be checking", () => {
    // A rename or a tightened glob must not turn this suite into a no-op that
    // reports green because it checked nothing.
    expect(configFiles).toContain("shopify.app.production.toml");
    expect(configFiles).toContain("shopify.app.toml.example");
    expect(configFiles).toContain("shopify.app.dev.toml.example");
  });

  for (const file of configFiles) {
    describe(file, () => {
      const config = readAppConfig(file);
      const configSubscriptions = config.webhooks?.subscriptions ?? [];

      it("declares its canonical scope string, character for character", () => {
        const expectedScopes = file.startsWith("shopify.app.dev.toml")
          ? CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES
          : CANONICAL_SHOPIFY_SCOPES;

        expect(config.access_scopes?.scopes).toBe(expectedScopes);
      });

      it("subscribes to exactly production's topics", () => {
        // A dev or default config that receives fewer topics than production
        // is not rehearsing what production runs; one that receives more
        // registers deliveries no route handles.
        const topics = configSubscriptions.flatMap(
          (subscription) => subscription.topics ?? [],
        );

        expect(new Set(topics)).toEqual(productionTopics);
        expect(topics).toHaveLength(new Set(topics).size);
      });

      it("subscribes to exactly production's compliance topics", () => {
        const complianceTopics = configSubscriptions.flatMap(
          (subscription) => subscription.compliance_topics ?? [],
        );

        expect(new Set(complianceTopics)).toEqual(productionComplianceTopics);
      });

      it("pins the same webhook api_version as production", () => {
        expect(config.webhooks?.api_version).toBe(
          production.webhooks?.api_version,
        );
      });

      it("carries no include_config_on_deploy, which CLI 4.x removed", () => {
        // The CLI silently rewrites the file to drop it, and the key implies a
        // choice ("should config be deployed?") that no longer exists — config
        // is always deployed now, which is what makes a drifted config a
        // production incident rather than a lint warning.
        const raw = readFileSync(join(REPO_ROOT, file), "utf8");
        expect(raw).not.toMatch(/^\s*include_config_on_deploy\s*=/m);
      });
    });
  }

  it("keeps any config that points at the production app identical to it", () => {
    // Scopes and topics are checked above for every file; this is the stricter
    // rule for the case that actually revokes a merchant's grant — a SECOND
    // config carrying production's client_id. Such a file is a loaded gun
    // whether it is named production or not, so it must match on the optional
    // scopes too.
    const productionClientId = production.client_id;
    expect(productionClientId).toBeTruthy();

    for (const file of configFiles) {
      if (file === "shopify.app.production.toml") continue;
      const config = readAppConfig(file);
      if (config.client_id !== productionClientId) continue;

      expect(
        config.access_scopes,
        `${file} targets the production app but its [access_scopes] differ — deploying it would change what merchants have granted`,
      ).toEqual(production.access_scopes);
      expect(
        config.webhooks,
        `${file} targets the production app but its [webhooks] differ — deploying it would change production's subscriptions`,
      ).toEqual(production.webhooks);
    }
  });
});

describe("released app version smoke test (P1-3.4)", () => {
  // The repository agreeing with itself proves nothing about what Shopify
  // released: a version can be deployed and never released, or released and
  // never approved by a merchant. These cover the comparison that
  // scripts/verify-released-app-version.ts runs against a live installation.
  const expected = expectedReleasedVersion(REPO_ROOT);

  it("expects the canonical scopes and the TOML's topics, in Shopify's enum spelling", () => {
    expect(new Set(expected.scopes)).toEqual(new Set(REQUIRED_SHOPIFY_SCOPES));
    expect(expected.topics).toContain("INVENTORY_LEVELS_UPDATE");
    expect(expected.topics).toContain("APP_UNINSTALLED");
    // Compliance topics live outside webhookSubscriptions, so asserting them
    // against a live shop would fail forever on a healthy app.
    expect(expected.topics).not.toContain("SHOP_REDACT");
  });

  it("converts a TOML topic into the enum the GraphQL API answers with", () => {
    expect(topicToEnum("inventory_levels/update")).toBe(
      "INVENTORY_LEVELS_UPDATE",
    );
    expect(topicToEnum("app/scopes_update")).toBe("APP_SCOPES_UPDATE");
  });

  it("passes a shop whose live installation matches the build", () => {
    const report = compareReleasedVersion("shop-a.myshopify.com", expected, {
      grantedScopes: [...expected.scopes],
      subscribedTopics: [...expected.topics],
    });

    expect(report.ok).toBe(true);
    expect(report.missingScopes).toEqual([]);
    expect(report.missingTopics).toEqual([]);
  });

  it("passes a grant that carries only the write handles, since write_x implies read_x", () => {
    // Shopify's own rule, already applied by grantedScopeSet/hasShopifyScopes
    // in access-scopes.ts. REQUIRED_SHOPIFY_SCOPES names both halves of each
    // pair, so a plain set difference would tell an operator that a fully
    // approved installation is missing read_products and read_inventory, and
    // send them chasing an approval the merchant has already given.
    // These scopes have no write counterpart.
    // Removing them would make the grant incomplete.
    const standalone = new Set([
      "read_locations",
      "read_orders",
      "read_all_orders",
    ]);
    const report = compareReleasedVersion("shop-a.myshopify.com", expected, {
      grantedScopes: expected.scopes.filter(
        (scope) => !scope.startsWith("read_") || standalone.has(scope),
      ),
      subscribedTopics: [...expected.topics],
    });

    expect(report.observed.grantedScopes).toEqual([
      "write_products",
      "write_inventory",
      "read_locations",
      "read_orders",
      "read_all_orders",
      "write_gift_cards",
      "write_gift_card_transactions",
    ]);
    expect(report.missingScopes).toEqual([]);
    // Nor are the implied read handles surplus in the other direction.
    expect(report.extraScopes).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("fails a shop that has not approved the released scopes", () => {
    // Exactly what a merchant looks like between the release and their
    // approval: everything else in place, write_inventory not granted.
    const report = compareReleasedVersion("shop-a.myshopify.com", expected, {
      grantedScopes: expected.scopes.filter(
        (scope) => scope !== "write_inventory",
      ),
      subscribedTopics: [...expected.topics],
    });

    expect(report.ok).toBe(false);
    expect(report.missingScopes).toEqual(["write_inventory"]);
  });

  it("fails a shop whose released version never subscribed the inventory topic", () => {
    // The P1-3 bug itself, observed from production rather than from the repo.
    const report = compareReleasedVersion("shop-a.myshopify.com", expected, {
      grantedScopes: [...expected.scopes],
      subscribedTopics: expected.topics.filter(
        (topic) => topic !== "INVENTORY_LEVELS_UPDATE",
      ),
    });

    expect(report.ok).toBe(false);
    expect(report.missingTopics).toEqual(["INVENTORY_LEVELS_UPDATE"]);
  });

  it("reports a live version that is AHEAD of this build without failing it", () => {
    // A rollback or an in-flight deploy: worth an operator's attention, but it
    // cannot break a merchant, so it must not block the check.
    const report = compareReleasedVersion("shop-a.myshopify.com", expected, {
      // read_publications, not read_customers: this case is meant to be the
      // benign one, and a live install holding a CUSTOMER scope would be a
      // protected-customer-data problem for an app approved at Level 1 that
      // reads no customer fields — not version skew. read_publications is the
      // historically accurate example: a released version went on declaring it
      // after the code stopped reading it (see the declaration test above).
      grantedScopes: [...expected.scopes, "read_publications"],
      subscribedTopics: [...expected.topics, "ORDERS_CREATE"],
    });

    expect(report.ok).toBe(true);
    expect(report.extraScopes).toEqual(["read_publications"]);
    expect(report.extraTopics).toEqual(["ORDERS_CREATE"]);
  });
});
