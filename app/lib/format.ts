// Shared formatting helpers for the Item Library and item detail pages —
// framework/Prisma-agnostic so both routes render money and timestamps the
// same way.

export type RelativeTimeOrigin = string | number | Date;

export function formatRelativeTime(
  iso: string | null,
  relativeTo: RelativeTimeOrigin = Date.now(),
): string {
  if (!iso) return "";
  const relativeToMs =
    relativeTo instanceof Date
      ? relativeTo.getTime()
      : typeof relativeTo === "number"
        ? relativeTo
        : new Date(relativeTo).getTime();
  const diffMs = relativeToMs - new Date(iso).getTime();
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// Absolute companion to formatRelativeTime, for the item detail page's
// "last refreshed" line (absolute + relative together).
export function formatAbsoluteTime(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  });
}

// Renders integer cents in the given ISO currency code. Returns null (rather
// than a placeholder string) when either input is missing, so callers decide
// their own fallback text ("—", "Variable", etc.) in context.
export function formatMoney(
  cents: number | null | undefined,
  currency: string | null | undefined,
): string | null {
  if (cents == null || !currency) return null;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
    }).format(cents / 100);
  } catch {
    // Unrecognized/placeholder currency code — still show a number rather
    // than nothing.
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

// Currency-aware minor-units → editable text round trip for price fields:
// 1250 USD cents -> "12.50", 1250 JPY -> "1250". null (variable pricing,
// no price) renders as "" so the field shows its placeholder instead.
export function priceInputValue(
  amount: number | null,
  currency: string,
): string {
  if (amount === null) return "";
  let digits = 2;
  try {
    digits =
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // Unrecognized currency code — assume the common two decimal places.
  }
  return (amount / 10 ** digits).toFixed(digits);
}

// Turns a SCREAMING_SNAKE_CASE enum value (e.g. Square's item_data.product_type)
// into a human-readable label: "FOOD_AND_BEV" -> "Food And Bev".
export function humanizeEnumValue(value: string): string {
  return value
    .toLowerCase()
    .split("_")
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

export interface PriceRangeInput {
  priceMinCents: number | null;
  priceMaxCents: number | null;
  hasVariablePrice: boolean;
  currency: string | null;
}

// Item-level price summary across all of an item's variations. Rules:
// - hasVariablePrice with no fixed floor -> "Variable"
// - hasVariablePrice with a fixed floor (some variations are fixed-priced
//   alongside variable ones) -> "From <min>"
// - a single fixed price shared by every variation -> that price
// - a range of fixed prices -> "<min> – <max>"
// - nothing priced at all -> "—"
export function formatPriceRange(input: PriceRangeInput): string {
  const { priceMinCents, priceMaxCents, hasVariablePrice, currency } = input;

  if (hasVariablePrice) {
    if (priceMinCents == null) return "Variable";
    return `From ${formatMoney(priceMinCents, currency)}`;
  }

  if (priceMinCents != null && priceMaxCents != null) {
    if (priceMinCents === priceMaxCents) {
      return formatMoney(priceMinCents, currency) ?? "—";
    }
    return `${formatMoney(priceMinCents, currency)} – ${formatMoney(priceMaxCents, currency)}`;
  }

  return "—";
}
