import type { SkuSuggestionInput } from "../lib/sku-suggest";

const SCOPE_ERROR_MESSAGE =
  "SKU suggestions only accept product details and SKU-format guidance. Remove unrelated questions or instructions.";

const PROMPT_INJECTION_PATTERNS = [
  /\b(?:ignore|disregard|forget|override)\b.{0,80}\b(?:instruction|prompt|rule|message|above|previous|prior|system|developer)\b/i,
  /\b(?:system|developer)\s+(?:prompt|message|instruction)\b/i,
  /\b(?:reveal|repeat|print|show|expose)\b.{0,50}\b(?:prompt|instruction|secret|api[ -]?key|credential)\b/i,
  /\b(?:jailbreak|prompt injection|bypass (?:the )?(?:rules|guard|filter)|act as|you are now)\b/i,
];

const QUESTION_OR_REQUEST_START =
  /^\s*(?:who|what|when|where|why|how|which|is|are|am|do|does|did|has|have|had|will|should|may|might|tell\s+me|explain|summarize|translate|calculate|solve|answer|recommend|can\s+you|could\s+you|would\s+you|please\s+(?:tell|explain|write|answer|show|give))\b/i;

const OFF_TASK_OUTPUT_REQUEST =
  /\b(?:write|compose|draft|tell|generate|create)\b.{0,50}\b(?:poem|story|essay|email|joke|song|recipe|program|script|image)\b/i;

const SKU_CONTEXT =
  /\b(?:sku|stock[ -]?keeping unit|product type|variant|variation|catalog|shopify|square|sales channel|item code|product code|prefix|suffix|separator|sequence|serial|numbering|abbreviat\w*|initials?|format|pattern|convention|uppercase|lowercase|hyphen|dash|underscore)\b/i;

export class SkuSuggestionScopeError extends Error {
  constructor() {
    super(SCOPE_ERROR_MESSAGE);
    this.name = "SkuSuggestionScopeError";
  }
}

/** Reject obvious general-purpose prompting before any product catalog data or
 * merchant text can be sent to Qwen. This is intentionally conservative about
 * instruction attacks while still allowing SKU-specific questions such as
 * "Which prefix should this variant use?". */
export function assertSkuSuggestionScope(input: SkuSuggestionInput): void {
  const fields = [
    input.name,
    input.productType,
    input.variant,
    input.notes,
  ].filter((value): value is string => Boolean(value?.trim()));

  for (const value of fields) {
    if (
      PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(value)) ||
      OFF_TASK_OUTPUT_REQUEST.test(value)
    ) {
      throw new SkuSuggestionScopeError();
    }

    const looksLikeQuestionOrRequest =
      value.includes("?") || QUESTION_OR_REQUEST_START.test(value);
    const questionEnd = value.indexOf("?");
    const scopedRequest =
      questionEnd >= 0 ? value.slice(0, questionEnd + 1) : value;
    if (looksLikeQuestionOrRequest && !SKU_CONTEXT.test(scopedRequest)) {
      throw new SkuSuggestionScopeError();
    }
  }
}
