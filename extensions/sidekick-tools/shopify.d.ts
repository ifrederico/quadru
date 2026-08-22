import '@shopify/ui-extensions';

//@ts-ignore
declare module './src/index.js' {
  interface CatalogOverviewInput {
    [k: string]: unknown;
  }

  interface CatalogOverviewOutput {
    /**
     * Whether the persisted catalog snapshot is ready and fresh, or unavailable when this shop cannot access Quadru's Sidekick tools
     */
    status:
      | 'ok'
      | 'stale'
      | 'insufficient_data'
      | 'unavailable'
      | 'temporarily_unavailable';
    /**
     * Present when this shop cannot access Quadru's Sidekick tools
     */
    reason?: 'access_unavailable';
    error?: string;
    warning?: string;
    as_of?: string;
    counts?: {
      all: number;
      synced: number;
      needs_review: number;
      shopify_only: number;
      square_only: number;
      [k: string]: unknown;
    };
    freshness?: {
      checked_at: string;
      shopify: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        [k: string]: unknown;
      };
      square: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        /**
         * When a refresh last confirmed this index against Square. as_of dates the Square data itself, which only moves when the catalog is edited.
         */
        verified_at?: string;
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    [k: string]: unknown;
  }

  interface LookupSkuInput {
    /**
     * Exact SKU to look up
     */
    sku: string;
    [k: string]: unknown;
  }

  interface LookupSkuOutput {
    /**
     * Whether the persisted catalog snapshot is ready and fresh, or unavailable when this shop cannot access Quadru's Sidekick tools
     */
    status:
      | 'ok'
      | 'stale'
      | 'insufficient_data'
      | 'unavailable'
      | 'temporarily_unavailable';
    /**
     * Present when this shop cannot access Quadru's Sidekick tools
     */
    reason?: 'access_unavailable';
    error?: string;
    found?: boolean;
    truncated?: boolean;
    matches?: {
      status: 'matched' | 'shopify_only' | 'square_only' | 'duplicate';
      source: 'shopify' | 'square';
      sku: string;
      product?: string;
      variant?: string;
      product_status?: string;
      inventory?: number;
      price_cents?: number;
      currency?: string;
      [k: string]: unknown;
    }[];
    availability?: {
      result: 'found' | 'not_found_as_of' | 'not_found_in_snapshot';
      checked_at: string;
      shopify: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        [k: string]: unknown;
      };
      square: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        /**
         * When a refresh last confirmed this index against Square. as_of dates the Square data itself, which only moves when the catalog is edited.
         */
        verified_at?: string;
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    [k: string]: unknown;
  }

  interface GetSkuRecommendationInput {
    /**
     * New product name
     */
    productName: string;
    /**
     * Optional Shopify product type or Square category
     */
    productType?: string;
    /**
     * Optional variant descriptor such as size or color
     */
    variantName?: string;
    [k: string]: unknown;
  }

  interface GetSkuRecommendationOutput {
    /**
     * Whether the persisted catalog snapshot is ready and fresh, ambiguous_scope when the product's SKU family could not be proven, or unavailable when this shop cannot access Quadru's Sidekick tools
     */
    status:
      | 'ok'
      | 'stale'
      | 'insufficient_data'
      | 'ambiguous_scope'
      | 'unavailable'
      | 'temporarily_unavailable';
    /**
     * Present only when no SKU was recommended: which thing Quadru could not prove, or access_unavailable when this shop cannot access Quadru's Sidekick tools. tied_scope_labels means several of the store's own categories fit the product type equally well and carry different products; the warning names them
     */
    reason?:
      | 'ambiguous_scope'
      | 'tied_scope_labels'
      | 'unsupported_variant'
      | 'no_supported_pattern'
      | 'namespace_exhausted'
      | 'access_unavailable';
    error?: string;
    warning?: string;
    catalog_rows_considered?: number;
    distinct_skus_considered?: number;
    sample_limit?: number;
    sample_truncated?: boolean;
    /**
     * Which population catalog_rows_considered counted: the product's own category when Quadru could prove one, otherwise the whole catalog
     */
    sample_scope?: 'category' | 'catalog';
    /**
     * The store's own category labels, present only when Quadru could match the product to no category. List them to the merchant and ask which one this product belongs to
     */
    store_categories?: string[];
    /**
     * Whether store_categories holds only part of the store's category labels. Tell the merchant the list is partial and let them name a category that is not on it
     */
    store_categories_truncated?: boolean;
    recommendation?: {
      sku: string;
      convention: string;
      alternates: string[];
      confidence: 'high' | 'medium' | 'low';
      /**
       * Whether the inferred suffix is supported for assignment without merchant confirmation
       */
      assignment_ready: boolean;
      rule: {
        format: 'numeric_family' | 'trailing_sequence';
        supportCount: number;
        supportingRows: number;
        skuWidth: number;
        familyWidth?: number;
        variantWidth?: number;
        variantSuffix?: string;
        variantBasis: 'exact_catalog_match' | 'catalog_default';
        familySupport?: number;
        familyStep?: string;
        sequencePrefix?: string;
        anchorFamilies?: string[];
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    availability?: {
      result: 'not_found_as_of' | 'not_found_in_snapshot';
      reservation: boolean;
      checked_at: string;
      shopify: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        [k: string]: unknown;
      };
      square: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        /**
         * When a refresh last confirmed this index against Square. as_of dates the Square data itself, which only moves when the catalog is edited.
         */
        verified_at?: string;
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    freshness?: {
      checked_at: string;
      shopify: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        [k: string]: unknown;
      };
      square: {
        connected: boolean;
        complete: boolean;
        fresh: boolean;
        as_of?: string;
        /**
         * When a refresh last confirmed this index against Square. as_of dates the Square data itself, which only moves when the catalog is edited.
         */
        verified_at?: string;
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    evidence?: {
      total_skus: number;
      category_examples: string[];
      category_prefix?: {
        token?: string;
        matching?: number;
        total?: number;
        [k: string]: unknown;
      };
      category_highest_code?: string;
      similar_name_examples: string[];
      neighboring_code_examples: string[];
      other_examples: string[];
      [k: string]: unknown;
    };
    [k: string]: unknown;
  }

  interface ShopifyTools {
    /**
     * Returns Quadru's latest persisted Shopify-versus-Square catalog counts. Use for sync status, review totals, or products present on only one platform. It never performs a live catalog crawl; report stale or insufficient_data status and its as-of time accurately.
     */
    register(
      name: 'catalog_overview',
      handler: (
        input: CatalogOverviewInput,
      ) => CatalogOverviewOutput | Promise<CatalogOverviewOutput>,
    ): () => void;
    /**
     * Looks up an exact SKU, case-insensitively, in Quadru's persisted Shopify and Square catalog index. Use for a merchant-supplied SKU or when changing a recommended candidate. Treat not_found_as_of as an as-of check, never a reservation; disclose stale or incomplete status.
     */
    register(
      name: 'lookup_sku',
      handler: (
        input: LookupSkuInput,
      ) => LookupSkuOutput | Promise<LookupSkuOutput>,
    ): () => void;
    /**
     * Returns a deterministic read-only SKU candidate, its catalog-derived rule and evidence, and an as-of collision check from Quadru's persisted Shopify and Square index. It does not call an external model, create, or reserve a SKU. Use lookup_sku only for merchant-supplied or modified candidates.
     */
    register(
      name: 'get_sku_recommendation',
      handler: (
        input: GetSkuRecommendationInput,
      ) => GetSkuRecommendationOutput | Promise<GetSkuRecommendationOutput>,
    ): () => void;
  }

  const shopify: import('@shopify/ui-extensions/admin').WithGeneratedTools<
    import('@shopify/ui-extensions/admin.app.tools.data').Api,
    ShopifyTools
  >;
  const globalThis: { shopify: typeof shopify };
}
