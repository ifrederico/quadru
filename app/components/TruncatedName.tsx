import type { CSSProperties, ReactNode } from "react";

import "../styles/truncated-name.css";

/** Single-line cell text that truncates with an ellipsis instead of wrapping
 *  or widening its column — unbounded nowrap content grows the table past its
 *  container and flips s-table into the stacked list variant. The whole clamp
 *  applies only at table-variant widths; in the phone list variant the text
 *  wraps at the full row width so SKUs and names show in full
 *  (see truncated-name.css). */
export function TruncatedName({
  maxWidth,
  wrap = false,
  reserve = false,
  children,
}: {
  maxWidth: number;
  /** Wrap within the width bound instead of ellipsizing — for content the
   *  merchant needs to read in full (product names), while codes like SKUs
   *  keep the one-line ellipsis. */
  wrap?: boolean;
  /** Also reserve maxWidth as the minimum, so the cell measures the same
   *  no matter what it holds. s-table offers no column sizing, so a column
   *  whose content changes (a variant group's SKU rollup swapping for real
   *  SKUs on expand) reflows the whole table unless its cells hold a
   *  constant footprint. */
  reserve?: boolean;
  children: ReactNode;
}) {
  const className = [
    "truncated-name",
    wrap && "truncated-name--wrap",
    reserve && "truncated-name--reserve",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={className}
      style={{ "--truncated-name-max": `${maxWidth}px` } as CSSProperties}
    >
      {children}
    </div>
  );
}
