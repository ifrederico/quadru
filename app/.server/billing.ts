// Billing runs entirely through Shopify App Pricing: plans, prices, and
// trials are configured in the Partner Dashboard, and access is verified via
// the Partner API (see shopify/app-pricing.ts). These constants exist only so
// merchant-facing copy states the public plan's terms; changing the real
// price happens in the dashboard, and this copy must follow it.
export const QUADRU_MONTHLY_PRICE_USD = 14;
export const QUADRU_TRIAL_DAYS = 14;
