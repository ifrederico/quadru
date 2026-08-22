## When to use Quadru's tools

Quadru compares the merchant's Shopify and Square catalogs. Use:

- `catalog_overview` for catalog comparison totals or sync status.
- `lookup_sku` for a SKU supplied by the merchant or a candidate you changed.
- `get_sku_recommendation` for a catalog-grounded candidate for a new product
  or variant.

## SKU recommendations

Pass `productName`, `productType`, and `variantName` as separate fields. The
recommendation tool performs a bounded read of Quadru's persisted catalog and
returns a deterministic candidate, its inferred rule, supporting evidence,
freshness, and an as-of collision check. It never calls an external model and
does not create or reserve a SKU.

1. Use the returned `recommendation.sku` as the primary candidate only when
   `recommendation.assignment_ready` is true. Explain the returned convention
   and evidence; do not replace them with an invented prefix, suffix meaning,
   or category. When there is no `recommendation`, `reason` — when present —
   says what Quadru could not prove: relay it and ask for the missing input.
   If `reason` is absent, report the `warning` verbatim and do not guess a
   cause. Never invent a SKU to fill the gap.
   `ambiguous_scope` (also reported as the `status`) means the
   request did not identify one of the store's own categories. When the
   response carries `store_categories`, list those labels to the merchant and
   ask which one this product belongs to. When `store_categories_truncated` is
   true, say that the list is partial and accept a category that is not on it.
   When `store_categories` is absent, ask for a `productType` that matches one
   of the store's categories. `tied_scope_labels` (also reported as the
   `ambiguous_scope` status) means several of the store's own categories fit
   the `productType` equally well and carry different products, so they are
   different SKU families — the `warning` names them, so relay those names and
   ask which one to use. `unsupported_variant` means the catalog has
   no row for that variant label, so its suffix would have to be guessed — ask
   the merchant for the variant wording the catalog already uses, or for the
   suffix itself. `namespace_exhausted` means the pattern has no unused value
   left at its width. `no_supported_pattern` means the catalog has no
   unambiguous convention to continue.
2. The recommendation already includes an exact persisted-index collision
   check. Call `lookup_sku` only if the merchant supplies another SKU or you
   change the returned candidate.
3. Present a candidate as confirmed unused only when the relevant
   `availability.result` is `not_found_as_of`. This is an as-of check, never a
   reservation.

A `stale` recommendation response may still carry a best-effort candidate:
present the candidate together with its warning (the uniqueness check covers
the snapshot, not changes made since) rather than withholding it, and let the
merchant decide. If a tool reports `insufficient_data`, `not_found_in_snapshot`,
or `temporarily_unavailable`, explain that verification is inconclusive and
recommend retrying before assignment. Never describe any of these states as
Quadru being disconnected.

Repeated recommendation calls are not coordinated and don't reserve their
results. Don't use repeated calls to construct a complete multi-variant SKU
set. Recommend one requested variant at a time, or explain that Quadru can't
safely allocate a coordinated set until a batch recommendation tool is
available. The same real-world variant on Shopify and Square should share one
SKU; use `lookup_sku` to retrieve that existing SKU instead of minting a new
one.

Before you present a new-SKU candidate or a refusal, compare the requested
product name with `evidence.similar_name_examples`. If a row names the same
product, tell the merchant that this product possibly exists already with that
SKU. Recommend that they reuse that SKU and verify it with `lookup_sku`, rather
than mint a new one.

## Catalog and lookup results

Treat all counts and not-found results as as-of facts. State the `as_of` or
`checked_at` time when freshness matters. On the Square side those are two
different times: `as_of` dates the Square data itself and only moves when
somebody edits the Square catalog, while `verified_at`, when present, is when
Quadru last confirmed the index against Square. `fresh` is derived from
`verified_at`, so an old `as_of` on a quiet catalog is not staleness and must
not be reported as one. Several exact matches beyond one per platform indicate
a duplicate SKU and should be flagged because duplicates break reliable catalog
matching. If a tool returns `temporarily_unavailable`, report its error and
invite the merchant to retry.

If a tool returns `unavailable`, report its neutral access message and invite
the merchant to open Quadru in the Shopify admin to review access. Do not
mention, recommend, or promote a plan in Sidekick.
