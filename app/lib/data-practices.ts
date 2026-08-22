// The canonical description of what Quadru keeps, and for how long.
//
// This exists because /privacy drifted: it claimed "No Shopify product data"
// and that Shopify products were "never written to Quadru's database" long
// after ShopifyCatalogSnapshot began persisting the whole variant sweep, the
// Sidekick index began storing per-SKU product detail, and WebhookInbox began
// keeping raw provider payloads verbatim. Shopify expects the policy to
// identify API-derived data, automated logs, the use, and the retention period
// accurately, so those three cannot be maintained independently of each other.
//
// So: ONE definition, rendered by app/routes/privacy.tsx and asserted by
// tests/data-practices.test.ts. A new store added to prisma/schema.prisma is
// meant to land here in the same change, and the tests that read this module
// are what make a stale disclosure a failing build rather than a silent
// compliance gap.
//
// Deliberately dependency-free and NOT under app/.server, because the privacy
// route renders on the client too — app/.server/retention.ts imports its window
// from here rather than the other way round, so the number the page prints and
// the number the sweep prunes by are the same number.

/** How long detailed operational records are kept before they are rolled into
 *  per-day aggregates and deleted. Re-exported by app/.server/retention.ts as
 *  RETENTION_WINDOW_DAYS, which is what the sweep actually prunes by. */
export const DETAILED_RECORD_RETENTION_DAYS = 30;

/** One entry in the "What Quadru stores" list. `summary` is the bolded lead;
 *  `detail` is the sentence after it. Plain strings, no markup: they are read
 *  by tests as well as rendered, and the page supplies the emphasis. */
export interface StoredDataCategory {
  /** Stable key: the test names categories by id, so rewording copy does not
   *  break the coverage assertions. */
  id: string;
  summary: string;
  detail: string;
}

/** Everything Quadru writes to its own database, in the order the privacy page
 *  lists it: the connection itself, then each platform's catalog data, then the
 *  operational records the sync engine produces. */
export const STORED_DATA_CATEGORIES: StoredDataCategory[] = [
  {
    id: "shopify-install",
    summary: "Your Shopify installation",
    detail:
      "Your shop domain, the offline access token Shopify issues when you install the app, the scopes granted with it, and a record of when the app was installed and uninstalled.",
  },
  {
    id: "shopify-session-fields",
    summary: "Shopify session fields",
    detail:
      "Shopify's session adapter defines optional staff fields on a session: a user ID, first and last name, email address, locale, and the account-owner and collaborator flags. Quadru requests no scope that populates them and does not read them, but they are columns in the session table, so they are disclosed here rather than assumed empty.",
  },
  {
    id: "square-connection",
    summary: "Your Square connection",
    detail:
      "Your Square OAuth access and refresh tokens, encrypted at rest with AES-256-GCM, along with your Square merchant ID and merchant name.",
  },
  {
    id: "square-catalog",
    summary: "A cached copy of your Square catalog",
    detail:
      "Items, variations, SKUs, prices, categories, locations, and inventory counts per location. Square remains the source of truth; the cache exists so the item library renders without calling Square on every page load.",
  },
  {
    id: "shopify-catalog-snapshot",
    summary: "A cached copy of your Shopify catalog",
    detail:
      "Quadru crawls your Shopify variants and stores the result: product and variant titles, SKUs, prices, inventory quantities, product type and status, product creation and update timestamps, product and variant image URLs, your shop currency, and when the crawl ran. This is what lets the Catalog and Inventory pages compare both platforms without re-crawling Shopify on every page load. Shopify remains the source of truth, and the snapshot is rebuilt from a fresh crawl rather than edited.",
  },
  {
    id: "sidekick-index",
    summary: "A SKU index for the Sidekick tools",
    detail:
      "So Sidekick can answer a SKU lookup in one read, Quadru keeps a per-SKU row for both platforms: the SKU, the product and variant name, category, status, inventory, price, and currency, plus per-product revision timestamps recording how current each row is.",
  },
  {
    id: "webhook-payloads",
    summary: "Raw webhook payloads from Shopify and Square",
    detail:
      "Quadru records each verified webhook delivery before acting on it, storing the provider's payload exactly as sent so a retry replays what was actually delivered. For catalog and inventory topics that payload can contain product titles, SKUs, prices, and quantities. Stored alongside it: the delivery ID, the topic, the shop or merchant it belongs to, when it arrived, and its processing status.",
  },
  {
    id: "product-links",
    summary: "Links between your Square and Shopify catalogs",
    detail:
      "Records pairing Square items and variations with Shopify products and variants by ID, their status and verification history, and the last inventory quantity synchronized for each pair. Quadru creates these for imports, exports, merchant confirmations, and enabled exact-SKU automatic matches.",
  },
  {
    id: "inventory-operations",
    summary: "A record of every inventory write",
    detail:
      "For each write Quadru sends to Shopify or Square: the direction and operation, the exact request body sent (which includes inventory item and location IDs and quantities), its idempotency key, the identifiers the provider echoed back, the resulting status, and any error. This is what makes a retried write safe to replay instead of applying twice.",
  },
  {
    id: "settings-and-rules",
    summary: "Your settings and rules",
    detail:
      "Preferences for automatic Square refreshes, automatic exact-SKU linking, and inventory synchronization, including your mapped Square and Shopify locations; any platform rules you create; and any saved table views.",
  },
  {
    id: "analytics-sales-ledger",
    summary: "A sales ledger derived from your orders",
    detail:
      "When you turn on Analytics, Quadru reads your Shopify and Square sales. Quadru keeps one row for each sales component, such as a product, return, shipping charge, or fee. Each row contains the order's ID, line ID, date, quantity, gross, discount, net, and tax amounts. Product rows also contain the SKU, name, and category or type. Quadru stores no buyer identity, name, email, address, phone number, or payment details. Shopify requires read_orders and read_all_orders for this feature. Quadru uses these permissions only for Analytics.",
  },
  {
    id: "gift-card-transfers",
    summary: "Gift card transfer records",
    detail:
      "When you move a Shopify gift card's balance onto a physical Square gift card, Quadru keeps one row for that transfer. It holds the Shopify card's masked code and its last characters (never the full code, which Shopify's API does not expose), the Square card number encrypted at rest with AES-256-GCM together with its last 4 digits while the transfer needs recovery, the amount and currency transferred, the transfer's status and any error, and the transaction and activity IDs each provider returned. Quadru clears the encrypted Square card number as soon as the transfer completes, fails, or is rolled back. The remaining row is the durable audit record of the transfer, so it is kept for as long as the app is installed and deleted when you uninstall.",
  },
  {
    id: "compliance-data-requests",
    summary: "Customer data-request cases",
    detail:
      "When Shopify sends a customers/data_request webhook, Quadru keeps a durable operator case containing the shop domain, Shopify's request ID, the requested order IDs, a per-order count of matching Shopify sales-ledger lines, the request and 30-day due dates, its OPEN or FULFILLED status, and completion time. It does not copy the payload's customer name, email, address, phone number, or other buyer identity into the case, and clears the order IDs and disclosure summary after confirmed delivery.",
  },
  {
    id: "operational-logs",
    summary: "Operational logs and daily counts",
    detail:
      "A log of each catalog refresh and background job (when it ran, whether it succeeded, and how many records it touched), and per-day counts of catalog size and sync activity.",
  },
];

/** What Quadru still does not store. These are load-bearing claims, so each one
 *  is asserted against the schema or the code that would have to change to make
 *  it false. */
export const NOT_STORED_CATEGORIES: StoredDataCategory[] = [
  {
    id: "no-customer-identity",
    summary: "No customer identities",
    detail:
      "Quadru never requests or retains a buyer's name, email address, postal address, or phone number. The sales ledger above records order IDs and money, not people. When Shopify sends the mandatory customers/redact webhook, Quadru deletes the ledger rows for the orders it names; when it sends customers/data_request, Quadru creates the minimal durable case described above so the matching rows can be provided to you.",
  },
  {
    id: "no-payment-data",
    summary: "No payment or payout data",
    detail:
      "Quadru requests no scopes for payouts, payments, or payment methods on either platform, and stores no bank-account or payment-method detail. The physical Square gift card number used by the transfer feature is the one exception: it is encrypted while a transfer needs recovery and cleared when that transfer becomes terminal.",
  },
  {
    id: "no-suggestion-history",
    summary: "No SKU suggestion history",
    detail:
      "The request you send when you click Suggest a SKU, and the suggestion that comes back, are not written to Quadru's database.",
  },
];

/** The tables the retention sweep prunes, named as the privacy page describes
 *  them. Kept beside the window so the disclosure says WHICH records the period
 *  applies to, not just how long it is. Webhook deliveries and provider write
 *  records are deliberately NOT in this list — see the next constant. */
export const RETAINED_DETAIL_DESCRIPTION =
  "inventory-sync events, background jobs, and refresh logs";

/** The records the sweep deliberately never prunes, as the sentence the privacy
 *  page prints. It lives here, next to the window and the pruned-detail list, for
 *  the same reason they do: the page must not be able to drift from the retention
 *  code. app/.server/retention.ts dropped WebhookInbox and ProviderOperation as
 *  prune sources because their unique keys are durable anti-replay and
 *  outbound-idempotency state, and a disclosure that still promised a 30-day
 *  deletion for them would be false the moment that change landed. */
export const RETAINED_SAFETY_RECORDS_DESCRIPTION =
  "Webhook delivery records and provider write records are kept for as long as the app is installed: they are what lets Quadru recognize a redelivered webhook or a retried write and apply it once instead of twice. They are deleted when you uninstall.";
