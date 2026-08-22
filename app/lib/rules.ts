// Platform rules: a merchant declares that matching products or variants live
// on ONE platform only (Shopify-only or Square-only). Title conditions cover a
// product. SKU and Variant conditions cover only the matching variants. This
// module is pure logic, safe to import from both server modules and route
// components — no Prisma, no .server imports.

export type RulePlatform = "SHOPIFY" | "SQUARE";
export type RuleConditionField = "sku" | "title" | "variant_title";
export type RuleConditionOperator = "is" | "starts_with" | "contains";

export interface RuleCondition {
  field: RuleConditionField;
  operator: RuleConditionOperator;
  value: string;
}

export const MAX_RULE_CONDITIONS = 10;
export const MAX_RULE_NOTES_LENGTH = 255;

const RULE_CONDITION_FIELDS: RuleConditionField[] = [
  "sku",
  "title",
  "variant_title",
];
const RULE_CONDITION_OPERATORS: RuleConditionOperator[] = [
  "is",
  "starts_with",
  "contains",
];
const RULE_PLATFORMS: RulePlatform[] = ["SHOPIFY", "SQUARE"];

const MAX_CONDITION_VALUE_LENGTH = 255;

function isRuleConditionField(value: unknown): value is RuleConditionField {
  return (
    typeof value === "string" &&
    RULE_CONDITION_FIELDS.includes(value as RuleConditionField)
  );
}

function isRuleConditionOperator(
  value: unknown,
): value is RuleConditionOperator {
  return (
    typeof value === "string" &&
    RULE_CONDITION_OPERATORS.includes(value as RuleConditionOperator)
  );
}

/** Validates a decoded JSON value (form input or the DB Json column) and
 *  returns the normalized (trimmed-value) array, or null if anything is
 *  invalid. */
export function parseRuleConditions(raw: unknown): RuleCondition[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (raw.length > MAX_RULE_CONDITIONS) return null;

  const normalized: RuleCondition[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const { field, operator, value } = entry as Record<string, unknown>;
    if (!isRuleConditionField(field)) return null;
    if (!isRuleConditionOperator(operator)) return null;
    if (typeof value !== "string") return null;

    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_CONDITION_VALUE_LENGTH) {
      return null;
    }

    normalized.push({ field, operator, value: trimmed });
  }

  return normalized;
}

export function parseRulePlatform(raw: unknown): RulePlatform | null {
  return typeof raw === "string" && RULE_PLATFORMS.includes(raw as RulePlatform)
    ? (raw as RulePlatform)
    : null;
}

const FIELD_LABELS: Record<RuleConditionField, string> = {
  sku: "SKU",
  title: "Title",
  variant_title: "Variant",
};

const OPERATOR_LABELS: Record<RuleConditionOperator, string> = {
  is: "is",
  starts_with: "starts with",
  contains: "contains",
};

/** Human summary, e.g. "SKU is ABC-1", "Title starts with Winter". */
export function describeCondition(condition: RuleCondition): string {
  return `${FIELD_LABELS[condition.field]} ${OPERATOR_LABELS[condition.operator]} ${condition.value}`;
}

export type RuleFormParse =
  | {
      ok: true;
      platform: RulePlatform;
      conditions: RuleCondition[];
      notes: string | null;
    }
  | { ok: false; error: string };

/** Shared validation for the create and edit rule actions. */
export function parseRuleForm(formData: FormData): RuleFormParse {
  const platform = parseRulePlatform(formData.get("platform"));
  if (!platform) {
    return { ok: false, error: "Choose a channel for this rule." };
  }

  const rawConditions = formData.get("conditions");
  let decoded: unknown;
  try {
    decoded = JSON.parse(typeof rawConditions === "string" ? rawConditions : "");
  } catch {
    return { ok: false, error: "Add at least one condition." };
  }

  const conditions = parseRuleConditions(decoded);
  if (!conditions) {
    return { ok: false, error: "Add at least one valid condition." };
  }

  const rawNotes = formData.get("notes");
  const trimmedNotes = typeof rawNotes === "string" ? rawNotes.trim() : "";
  if (trimmedNotes.length > MAX_RULE_NOTES_LENGTH) {
    return {
      ok: false,
      error: `Notes must be ${MAX_RULE_NOTES_LENGTH} characters or fewer.`,
    };
  }

  return {
    ok: true,
    platform,
    conditions,
    notes: trimmedNotes.length > 0 ? trimmedNotes : null,
  };
}

/** Mirrors normalizeSku in app/.server/catalog-compare.ts (trim + uppercase)
 *  without importing from .server. */
function normalizeForMatch(value: string): string {
  return value.trim().toUpperCase();
}

function conditionMatchesValue(
  operator: RuleConditionOperator,
  candidate: string,
  target: string,
): boolean {
  switch (operator) {
    case "is":
      return candidate === target;
    case "starts_with":
      return candidate.startsWith(target);
    case "contains":
      return candidate.includes(target);
  }
}

function conditionSatisfied(
  condition: RuleCondition,
  candidate: string,
): boolean {
  const target = normalizeForMatch(condition.value);
  return conditionMatchesValue(
    condition.operator,
    normalizeForMatch(candidate),
    target,
  );
}

export interface RuleVariantCandidate {
  sku: string | null;
  title: string | null;
}

export interface RuleProductCandidate {
  skus: string[];
  title: string;
  variants?: RuleVariantCandidate[];
}

/** SKU and Variant conditions select individual variants. A rule that has
 *  only Title conditions selects the full product. */
export function ruleHasVariantConditions(
  conditions: RuleCondition[],
): boolean {
  return conditions.some((condition) => condition.field !== "title");
}

/** True when one variant satisfies every condition. Product Title conditions
 *  use the parent title. SKU and Variant conditions use this same variant. */
export function ruleCoversVariant(
  conditions: RuleCondition[],
  productTitle: string,
  variant: RuleVariantCandidate,
): boolean {
  if (conditions.length === 0 || !ruleHasVariantConditions(conditions)) {
    return false;
  }

  return conditions.every((condition) => {
    if (condition.field === "title") {
      return conditionSatisfied(condition, productTitle);
    }
    if (condition.field === "sku") {
      return variant.sku !== null && conditionSatisfied(condition, variant.sku);
    }
    return (
      variant.title !== null && conditionSatisfied(condition, variant.title)
    );
  });
}

/** True only when EVERY condition is satisfied. Empty conditions returns
 *  false — a rule that matches everything by accident is worse than one
 *  that matches nothing. */
export function ruleCoversProduct(
  conditions: RuleCondition[],
  product: RuleProductCandidate,
): boolean {
  if (conditions.length === 0) return false;

  if (!ruleHasVariantConditions(conditions)) {
    return conditions.every((condition) =>
      conditionSatisfied(condition, product.title),
    );
  }

  // Older call sites and stored SKU rules predate variant summaries. Treat
  // each SKU as one variant so their matching remains deterministic.
  const variants =
    product.variants ??
    product.skus.map((sku) => ({ sku, title: null }));
  return variants.some((variant) =>
    ruleCoversVariant(conditions, product.title, variant),
  );
}
