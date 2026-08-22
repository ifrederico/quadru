/* Pure comparison behind the released-app-version smoke test (to-do.md P1-3.4).
 *
 * tests/production-app-config.test.ts proves the REPOSITORY agrees with itself.
 * It cannot prove anything about what Shopify actually released: `shopify app
 * deploy` creates a version, and a version becomes live only when it is
 * released and (for a scope change) approved by each merchant. Between those
 * steps the repo says one thing and production behaves like another — the
 * app believes it has write_inventory, the merchant never approved it, and the
 * first push fails.
 *
 * So this module compares the repo's declaration against what a LIVE
 * INSTALLATION reports: `currentAppInstallation.accessScopes` for the grant, and
 * `webhookSubscriptions` for the topics that will actually be delivered. That is
 * the released version as the merchant experiences it, which is the only version
 * that matters. Releasing the version and collecting merchant approvals are
 * operational steps and deliberately out of scope here; this only tells an
 * operator whether they have happened.
 *
 * No IO, no Prisma, no Shopify client: scripts/verify-released-app-version.ts
 * supplies the observations and this decides what they mean, so the decision is
 * unit-testable without a store.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

import {
  REQUIRED_SHOPIFY_SCOPES,
  expandShopifyScopes,
  missingShopifyScopes,
} from "../app/.server/shopify/access-scopes";

export interface ReleasedVersionExpectation {
  /** Scopes the released version must grant, from the code's canonical list. */
  scopes: string[];
  /** Non-compliance topics, as Shopify's WebhookSubscriptionTopic enum spells
   *  them, from shopify.app.production.toml. */
  topics: string[];
}

export interface ReleasedVersionObservation {
  /** `currentAppInstallation.accessScopes[].handle`. */
  grantedScopes: string[];
  /** `webhookSubscriptions.nodes[].topic`, already in enum form. */
  subscribedTopics: string[];
}

export interface ReleasedVersionReport {
  ok: boolean;
  shop: string;
  expected: ReleasedVersionExpectation;
  observed: ReleasedVersionObservation;
  /** Required but not granted: the merchant has not approved the released
   *  scope set (or the version was never released). Features gate off. */
  missingScopes: string[];
  /** Granted but not required: harmless at runtime, but it means the live
   *  version asks for a permission this code never uses. */
  extraScopes: string[];
  /** Declared but not registered: the route exists and will receive nothing,
   *  which is the exact shape of the P1-3 bug. */
  missingTopics: string[];
  /** Registered but not declared: a leftover subscription from an older
   *  version that this build has no handler for. */
  extraTopics: string[];
}

/** Shopify's REST/TOML topic ("inventory_levels/update") in the enum spelling
 *  the GraphQL API answers with ("INVENTORY_LEVELS_UPDATE"). Converted in this
 *  direction because the reverse is ambiguous: nothing in the enum says which
 *  underscore was the slash. */
export function topicToEnum(topic: string): string {
  return topic.trim().toUpperCase().replace(/\//g, "_");
}

interface AppConfigShape {
  webhooks?: {
    subscriptions?: Array<{ topics?: string[] }>;
  };
}

/** What the repository says the released version should be. Reads the
 *  production TOML for topics and the code's canonical list for scopes —
 *  the two sources tests/production-app-config.test.ts already pins together. */
export function expectedReleasedVersion(
  repoRoot: string,
): ReleasedVersionExpectation {
  const config = parse(
    readFileSync(join(repoRoot, "shopify.app.production.toml"), "utf8"),
  ) as AppConfigShape;
  const topics = (config.webhooks?.subscriptions ?? []).flatMap(
    (subscription) => subscription.topics ?? [],
  );
  return {
    scopes: [...REQUIRED_SHOPIFY_SCOPES],
    // Compliance topics are deliberately excluded: Shopify manages them
    // outside webhookSubscriptions, so asserting them here would fail forever
    // against a perfectly healthy app.
    topics: topics.map(topicToEnum).sort(),
  };
}

function difference(a: readonly string[], b: readonly string[]): string[] {
  const other = new Set(b);
  return [...new Set(a)].filter((value) => !other.has(value)).sort();
}

/** Compare, and be explicit about which direction each mismatch points. Extra
 *  scopes and extra topics are reported but do NOT fail the check: they mean
 *  the live version is ahead of this build (a rollback, or a deploy still in
 *  flight), which an operator must see but which cannot break a merchant.
 *  Missing ones do fail: those are the features that will not work. */
export function compareReleasedVersion(
  shop: string,
  expected: ReleasedVersionExpectation,
  observed: ReleasedVersionObservation,
): ReleasedVersionReport {
  // Scopes are compared through the SAME helpers the runtime gates use, not a
  // plain set difference: at Shopify `write_x` implies `read_x`, so a grant
  // that carries only the write handle satisfies a required read handle. A
  // set difference would report read_inventory as "not approved" for an
  // installation that can in fact read AND write it, and this report is what
  // an operator uses to decide whether a release has landed.
  const missingScopes = missingShopifyScopes(
    observed.grantedScopes,
    expected.scopes,
  );
  // Extras are measured against the EXPANDED expectation for the mirror image
  // of the same rule: a read handle the expectation only names in its write
  // form is implied, not surplus.
  const extraScopes = difference(
    observed.grantedScopes,
    expandShopifyScopes(expected.scopes),
  );
  const missingTopics = difference(expected.topics, observed.subscribedTopics);
  const extraTopics = difference(observed.subscribedTopics, expected.topics);

  return {
    ok: missingScopes.length === 0 && missingTopics.length === 0,
    shop,
    expected,
    observed,
    missingScopes,
    extraScopes,
    missingTopics,
    extraTopics,
  };
}
