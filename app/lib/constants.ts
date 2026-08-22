// Shown before disconnecting. Disconnect really does drop the whole cached
// Item Library, so the warning has to be honest — but "delete your items" is
// exactly the sentence a merchant will misread as "delete my products",
// somewhere, permanently. Say what is deleted (our copy), say plainly what is
// not (anything in Square or Shopify), and say it is reversible.
export const DISCONNECT_WARNING =
  "Quadru will delete its saved copy of your Square Item Library. Nothing is removed from Square or Shopify; this only clears what Quadru has cached. You can reconnect at any time and your items will be pulled in again.";

// A Square catalog write refused because the connection is missing or no
// longer accepts our token. The VERB deliberately tracks the surface the
// refusal appears on, because that is what the merchant was just doing:
// "editing" on the item editor and bulk edit, "managing" on the Library and
// the Shopify-product export panel, "exporting" on the /api/export-to-square
// endpoint (which has one call site and keeps its string inline). What was
// worth centralizing is the two wordings that genuinely have two call sites
// each — those had already been copy-pasted, and a copy-paste is where the
// next edit drifts.
export const RECONNECT_BEFORE_EDITING_ITEMS =
  "Reconnect Square before editing catalog items.";
export const RECONNECT_BEFORE_MANAGING_ITEMS =
  "Reconnect Square before managing catalog items.";

// The gift-card transfer page's two merchant-facing strings, here for the same
// reason as the pair above: each has two render sites, and a copy-paste is
// where the next edit drifts. The zero-balance warning appears on the confirm
// step (in the confirmation banner and again in the success toast); the
// reconnect line appears on the Square scope gate (in the banner and in the
// toast a blocked action returns). The transfer leaves the Shopify card at
// zero rather than deactivating it, so say what the customer walks out with.
export const GIFT_CARD_ZERO_BALANCE_WARNING =
  "The Shopify gift card will be left at a zero balance. The customer keeps the physical Square card.";
export const RECONNECT_BEFORE_GIFT_CARD_TRANSFERS =
  "Reconnect Square to enable gift card transfers.";
