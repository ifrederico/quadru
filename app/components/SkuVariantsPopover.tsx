import type { CSSProperties, MouseEvent, ReactNode } from "react";

// The variant disclosure the catalog and Square Products tables share: a
// cell summary doubles as a button that opens a popover listing every
// variant. It answers "what is behind this row?" without a second row grain,
// which is why neither table expands any more.

export const SKU_VARIANTS_BUTTON_CLASS = "sku-variants-button";

/** The class a table cell wears when its whole area opens a popover. */
export const DISCLOSURE_CELL_CLASS = "disclosure-cell";

/** The light-DOM box that carries the hover wash inside a disclosure cell,
 *  since the shadow-sealed cell box cannot (see the styles below). */
export const DISCLOSURE_CELL_FILL_CLASS = "disclosure-cell-fill";

/** Widens a click anywhere in the cell to the opener button. Delegation, not
 *  a stretched overlay: an absolutely positioned overlay needs the cell to be
 *  its containing block, and a custom table cell does not reliably establish
 *  one, so the overlay could escape the cell and swallow clicks meant for
 *  the toolbar (seen live: opening the sort menu popped a row's SKU list). */
function forwardCellClickToOpener(event: MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  // The button handles itself; clicks inside the open popover are the
  // popover's own business.
  if (target.closest("button, s-popover")) return;
  // Runs in the capture phase (see disclosureCellProps), so the stop lands
  // before the row's own click handling: a forwarded click must open the
  // popover, not also fire the row's clickDelegate navigation.
  event.stopPropagation();
  event.currentTarget
    .querySelector<HTMLButtonElement>("button[commandfor]")
    ?.click();
}

/** Cell attributes for a disclosure cell, or nothing when the cell holds no
 *  opener (an inert badge, a single SKU): only a real disclosure may read as
 *  clickable. `class`, not className: React writes className verbatim onto a
 *  custom element, so the server markup would carry an attribute no
 *  stylesheet can match. */
export function disclosureCellProps(enabled: boolean): {
  class?: string;
  onClickCapture?: (event: MouseEvent<HTMLElement>) => void;
} {
  // Capture, not bubble: the row underneath may carry a clickDelegate, and
  // its native listener would run before a bubble-phase React handler could
  // stop it. Capture runs first, so the forwarder can claim the click.
  return enabled
    ? { class: DISCLOSURE_CELL_CLASS, onClickCapture: forwardCellClickToOpener }
    : {};
}

// Native button, not s-clickable, for the Channels cell button's reason:
// s-clickable's hover wash paints a box far larger than the text. Font and
// color inherit so the summary reads exactly like the plain cells around it.
// Rendered once per page (see the <style> beside each table).
export const SKU_VARIANTS_BUTTON_STYLES = `
button.${SKU_VARIANTS_BUTTON_CLASS} {
  appearance: none;
  border: none;
  margin: 0;
  padding: 0;
  background: transparent;
  font: inherit;
  color: inherit;
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  cursor: pointer;
  border-radius: var(--p-border-radius-100, 0.25rem);
}
button.${SKU_VARIANTS_BUTTON_CLASS}:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
button.${SKU_VARIANTS_BUTTON_CLASS} .sku-variants-button-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Disclosure hint, same treatment as the Channels cell's: the chevron's
   space is always reserved so revealing it cannot reflow the row; it fades
   in to say "this opens". The whole table cell is the hover trigger, not
   just the text, so the hint appears before the pointer finds the small
   button. */
button.${SKU_VARIANTS_BUTTON_CLASS} .sku-variants-chevron {
  display: inline-flex;
  align-items: center;
  margin-inline-start: var(--p-space-050, 0.125rem);
  opacity: 0;
}
s-table-row:hover .sku-variants-chevron,
button.${SKU_VARIANTS_BUTTON_CLASS}:hover .sku-variants-chevron,
button.${SKU_VARIANTS_BUTTON_CLASS}:focus-visible .sku-variants-chevron {
  opacity: 1;
}
/* The admin's index-table hover model: the whole row washes light grey and
   every disclosure hint appears, then the hovered cell's own wash (below)
   goes a step darker. The row host paints no box of its own (confirmed
   live: a background here shows nothing), so the rule sets a custom
   property instead. Custom properties inherit through the shadow boundary
   into the real cell boxes, where TableRowHoverWash's injected sheet reads
   it. Without that injector the variable is inert. */
s-table-row:hover {
  --quadru-row-wash: var(--p-color-bg-surface-hover, #f7f7f7);
}
/* The cell, not the few characters inside it, is the target: hovering
   anywhere in the cell sets :hover on the s-table-cell host, and the click
   is widened by disclosureCellProps forwarding cell clicks to the opener.
   The wash cannot sit on the cell's own rectangle: Polaris renders the real
   cell box inside the component's shadow root and the s-table-cell host is
   display: contents, so a host background paints nothing. The fill div is
   the workaround: it mirrors the shadow cell's own padding (.table-cell in
   polaris.js: .5rem .75rem) as an equal negative margin, so its box reaches
   the real cell edges without moving the content, and its min-block-size
   approximates the image-led row height so the wash spans the row. If
   Polaris changes its cell padding these constants drift; the failure is a
   slightly short wash, never broken layout. */
div.${DISCLOSURE_CELL_FILL_CLASS} {
  display: flex;
  align-items: center;
  margin: -0.5rem -0.75rem;
  padding: 0.5rem 0.75rem;
  min-block-size: 2.5rem;
  cursor: pointer;
}
s-table-cell.${DISCLOSURE_CELL_CLASS}:hover div.${DISCLOSURE_CELL_FILL_CLASS} {
  background: var(--p-color-bg-surface-secondary-hover, #ebebeb);
}
`;

/** One popover line: a variant's display name and its SKU, plus the two
 *  optional facts that turn the list into a small table. A caller either
 *  gives every entry the extras or none of them. */
export interface SkuVariantEntry {
  key: string;
  name: string | null;
  sku: string | null;
  /** Already formatted for display, for example "$12.00" or "Variable". */
  priceLabel?: string | null;
  /** A badge, usually, so the caller keeps its own status wording. */
  status?: ReactNode;
}

/** The cell's summary as the popover opener. Children are the visible text
 *  (for example "TEA-001 +3", or a variant count); the chevron rides after
 *  it in reserved space so hover cannot shift the column. */
export function SkuVariantsButton({
  popoverId,
  productName,
  label,
  children,
}: {
  popoverId: string;
  productName: string;
  /** Replaces the default "Show the SKUs of …" label, for a column whose
   *  summary is not a SKU (the catalog's Variants column). */
  label?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={SKU_VARIANTS_BUTTON_CLASS}
      aria-label={label ?? `Show the SKUs of ${productName}`}
      {...{ commandfor: popoverId, command: "--show" }}
    >
      <span className="sku-variants-button-text">{children}</span>
      <span className="sku-variants-chevron" aria-hidden="true">
        <s-icon type="chevron-down" size="small" color="subdued" />
      </span>
    </button>
  );
}

/** The variant's own name, or a subdued placeholder when it has none. */
function entryName(entry: SkuVariantEntry) {
  return entry.name?.trim() ? (
    entry.name
  ) : (
    <s-text color="subdued">Unnamed</s-text>
  );
}

/** The four-column table the Square Products page opens: name, SKU, price,
 *  and stock status. Grey well with hairlines between the rows, the shape
 *  the catalog's comparison card established. */
function VariantsTable({
  entries,
  detailed,
}: {
  entries: SkuVariantEntry[];
  detailed: boolean;
}) {
  // A native table, not per-row grids or s-table: the table layout
  // algorithm sizes each column across every row at once (per-row grids
  // let the auto tracks drift row by row), and s-table cannot be pinned to
  // its table variant inside a popover-width container.
  const cell: CSSProperties = {
    padding: "0.375rem 0.5rem",
    verticalAlign: "middle",
    textAlign: "start",
  };
  const endCell: CSSProperties = {
    ...cell,
    textAlign: "end",
    whiteSpace: "nowrap",
  };
  const headCell: CSSProperties = { ...cell, fontWeight: 400 };
  const headEndCell: CSSProperties = { ...endCell, fontWeight: 400 };
  const rowLine: CSSProperties = {
    borderTop:
      "var(--p-border-width-025, 0.0625rem) solid var(--p-color-border-secondary, #ebebeb)",
  };
  // Popover-local clamp: TruncatedName's rules are scoped to the table
  // variants, so inside the popover each cell carries its own one-line
  // ellipsis.
  const clamp = (content: ReactNode, maxWidth: number) => (
    <span
      style={{
        display: "block",
        maxWidth,
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      }}
    >
      {content}
    </span>
  );
  const label = (text: string) => <s-text color="subdued">{text}</s-text>;
  return (
    <s-box background="subdued" borderRadius="base" padding="small-100">
      <div style={{ maxHeight: 260, overflowY: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={headCell}>{label("Variant")}</th>
              <th style={headCell}>{label("SKU")}</th>
              {detailed && <th style={headEndCell}>{label("Price")}</th>}
              {detailed && <th style={headCell}>{label("Status")}</th>}
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.key} style={rowLine}>
                <td style={cell}>{clamp(entryName(entry), 140)}</td>
                <td style={cell}>
                  {clamp(
                    entry.sku ?? <s-text color="subdued">No SKU</s-text>,
                    130,
                  )}
                </td>
                {detailed && (
                  <td style={endCell}>{entry.priceLabel ?? "—"}</td>
                )}
                {detailed && (
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    {entry.status ?? null}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </s-box>
  );
}

/** The variant list, in the card shape the other table popovers share: one
 *  table for both pages, whose Price and Status columns appear only when
 *  the caller gives its entries those facts. Scrolls past roughly ten rows
 *  so a large variant set cannot outgrow the viewport. */
export function SkuVariantsPopover({
  popoverId,
  entries,
}: {
  popoverId: string;
  entries: SkuVariantEntry[];
}) {
  const detailed = entries.some(
    (entry) => entry.priceLabel !== undefined || entry.status !== undefined,
  );
  return (
    <s-popover id={popoverId}>
      <s-box
        padding="small-100"
        minInlineSize={detailed ? "320px" : "240px"}
        maxInlineSize={detailed ? "440px" : "320px"}
      >
        <VariantsTable entries={entries} detailed={detailed} />
      </s-box>
    </s-popover>
  );
}

/** The Variants column cell both tables share: how many variants the row
 *  has, as the opener for the popover that lists them. Every row carries the
 *  disclosure, because a count alone never says which variants those are.
 *  Right-aligned under its numeric header; a count never truncates, so it
 *  needs no width clamp. */
export function VariantsCell({
  popoverId,
  productName,
  entries,
}: {
  popoverId: string;
  productName: string;
  entries: SkuVariantEntry[];
}) {
  return (
    <div
      className={DISCLOSURE_CELL_FILL_CLASS}
      style={{ justifyContent: "flex-end", minInlineSize: 80 }}
    >
      <SkuVariantsButton
        popoverId={popoverId}
        productName={productName}
        label={`Show the variants of ${productName}`}
      >
        {entries.length}
      </SkuVariantsButton>
      <SkuVariantsPopover popoverId={popoverId} entries={entries} />
    </div>
  );
}
