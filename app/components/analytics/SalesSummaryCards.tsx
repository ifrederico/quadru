import { Fragment, useEffect, useState } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";

import type {
  BreakdownRow,
  ChannelSales,
  SalesSummaryWindow,
} from "../../.server/analytics/aggregate";
import { percentChange } from "../../lib/analytics-periods";
import { DeltaBadge, compactMoney, formatMoney } from "./SalesOverTimeCard";

// The house channel colors (OrdersByChannelCard uses the same pair).
const CHANNEL_META: Record<
  ChannelSales["source"],
  { label: string; color: string }
> = {
  SHOPIFY: { label: "Shopify", color: "rgb(19, 172, 240)" },
  SQUARE: { label: "Square", color: "#7856d8" },
};

const BAR_CURRENT = "rgb(19, 172, 240)";
const BAR_COMPARISON = "rgba(19, 172, 240, 0.22)";
const DONUT_EMPTY = "#e3e3e3";

// Inline like every embedded-page style (route-imported CSS can fail to
// apply in the embedded-admin dev session). .analytics-delta restates the
// chart card's rule so these cards stand alone on the page.
const SUMMARY_STYLES = `
.analytics-delta {
  font-size: 13px;
  font-weight: 600;
}
.analytics-summary-value {
  color: #202223;
  font-size: 20px;
  font-weight: 650;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
/* The em-dash placeholder when there is no comparison to compute against;
   width-reserved so values still line up with rows that have a delta. */
.analytics-delta-none {
  font-size: 13px;
  font-weight: 600;
  color: #8a8a8a;
}
.analytics-donut-frame {
  position: relative;
  block-size: 250px;
  inline-size: 100%;
}
.analytics-donut-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  pointer-events: none;
}
.analytics-donut-total {
  color: #202223;
  font-size: 30px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.analytics-donut-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 16px 24px;
  justify-content: center;
  margin-block-start: 12px;
}
.analytics-donut-legend-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #616161;
  font-size: 13px;
}
.analytics-donut-legend-dot {
  inline-size: 8px;
  block-size: 8px;
  border-radius: 999px;
  flex-shrink: 0;
}
.analytics-donut-legend-value {
  margin-block-start: 2px;
  padding-inline-start: 14px;
  color: #303030;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.analytics-bar-row {
  padding-block: 8px;
}
.analytics-bar-label {
  color: #303030;
  font-size: 13px;
  margin-block-end: 4px;
}
.analytics-bar-line {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-block: 2px;
}
.analytics-bar-fill {
  block-size: 14px;
  border-radius: 3px;
  flex-shrink: 0;
}
.analytics-bar-line--comparison .analytics-bar-fill {
  block-size: 10px;
}
.analytics-bar-value {
  color: #303030;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.analytics-bar-line--comparison .analytics-bar-value {
  color: #8a8a8a;
}
.analytics-heading-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.analytics-donut-split {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 24px;
  flex-wrap: wrap;
  padding-block-start: 8px;
}
/* The ring takes the room: it grows with the card (up to 300px) and never
   shrinks below 220px — in a narrow card the legend wraps underneath
   instead of squeezing the circle. */
.analytics-donut-split-chart {
  position: relative;
  flex: 1 1 220px;
  min-inline-size: 220px;
  max-inline-size: 300px;
  aspect-ratio: 1 / 1;
}
/* Legend as a tight two-column table (native-Analytics style): name and
   value sit close together, values right-align against each other, and the
   block takes only the width it needs instead of stretching to the card
   edge. Shared by the donut cards and the metric-breakdown cards. */
.analytics-legend-table {
  display: grid;
  grid-template-columns: auto auto;
  column-gap: 16px;
  row-gap: 10px;
  align-items: center;
  justify-content: start;
}
.analytics-legend-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #616161;
  font-size: 13px;
}
/* Long names cut at ~16 characters with an ellipsis, like the native
   legends; the full name stays in the title attribute. */
.analytics-legend-label {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  min-inline-size: 0;
}
.analytics-legend-label > span:first-child {
  max-inline-size: 16ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.analytics-legend-metric {
  color: #8c9196;
  font-size: 11px;
  white-space: nowrap;
}
.analytics-legend-value {
  justify-self: end;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  white-space: nowrap;
  color: #202223;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.analytics-legend-more {
  grid-column: 1 / -1;
  color: #8a8a8a;
  font-size: 13px;
}
.analytics-breakdown-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
}
.analytics-breakdown-row:nth-child(even) {
  background: #f6f6f7;
}
.analytics-breakdown-figures {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  white-space: nowrap;
}
.analytics-breakdown-value {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: #202223;
}
/* The edit pen stays invisible until the CARD is hovered (or the button
   itself is keyboard-focused) — quiet chrome, not a control that competes
   with the numbers. The scope div wraps the card's content because the
   s-section host is display:contents and cannot take :hover itself. */
.analytics-card-edit {
  opacity: 0;
  transition: opacity 120ms ease;
}
.analytics-card-hover-scope:hover .analytics-card-edit,
.analytics-card-edit:focus-within {
  opacity: 1;
}
/* Reported sales by channel as stacked bars: one horizontal bar PER channel,
   Shopify above Square, widths proportional on a shared scale. A zero
   channel keeps a minimum sliver so it reads as "nothing sold here yet",
   not as missing. */
.analytics-stacked-bars {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-block-start: 8px;
}
.analytics-stacked-bar-fill {
  block-size: 70px;
  min-inline-size: 8px;
}
/* The channel card fills its grid cell so the legend can pin to the card's
   bottom edge — beside the taller main chart the middle would otherwise
   read as dead space. */
.analytics-channel-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  block-size: 100%;
}
.analytics-channel-card-legend {
  margin-block-start: auto;
  padding-block-start: 12px;
  display: flex;
  justify-content: center;
}
`;

// Whole dollars, like the native top-N lists: at bar scale cents are noise.
function wholeMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

/** The chart heading's dotted "this has a definition" pattern, reused for
 *  these cards: hover/focus opens the paired tooltip. An optional action
 *  button sits at the card's far edge; the tooltip pairs by id so it stays
 *  OUTSIDE the flex row, which must only see heading and button. */
function DefinedHeading({
  text,
  definition,
  action,
}: {
  text: string;
  definition: string;
  /** A quiet edit-pen beside the title (label becomes the accessible
   *  name), linking to the card's settings page. */
  action?: { label: string; href: string };
}) {
  const id = `${text.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-definition`;
  const heading = (
    <s-text type="strong" interestFor={id}>
      <span
        style={{
          fontWeight: 650,
          borderBlockEnd: "2px dotted #cccccc",
          paddingBlockEnd: "1px",
        }}
      >
        {text}
      </span>
    </s-text>
  );
  return (
    <>
      {action ? (
        <div className="analytics-heading-row">
          {heading}
          <span className="analytics-card-edit">
            <s-button
              variant="tertiary"
              icon="edit"
              accessibilityLabel={action.label}
              href={action.href}
            />
          </span>
        </div>
      ) : (
        heading
      )}
      <s-tooltip id={id}>{definition}</s-tooltip>
    </>
  );
}

function Delta({ changePct }: { changePct: number | null }) {
  if (changePct === null) {
    return <span className="analytics-delta-none">—</span>;
  }
  return <DeltaBadge changePct={changePct} />;
}

/** One top-row metric card: defined heading, value, delta — no chart. */
export function MetricCard({
  heading,
  definition,
  value,
  changePct,
}: {
  heading: string;
  definition: string;
  /** Already formatted for display (money or count). */
  value: string;
  changePct: number | null;
}) {
  return (
    <s-section accessibilityLabel={heading}>
      <style>{SUMMARY_STYLES}</style>
      <s-stack direction="block" gap="small-200">
        <DefinedHeading text={heading} definition={definition} />
        <s-stack direction="inline" gap="small-200" alignItems="baseline">
          <span className="analytics-summary-value">{value}</span>
          <Delta changePct={changePct} />
        </s-stack>
      </s-stack>
    </s-section>
  );
}

/** The six additive rows of the sales calculation, zebra-striped like the
 *  native card. The values come off computeSalesSummary display-signed, so
 *  this card only formats — the arithmetic identity (gross + discounts +
 *  reversals = net; net + taxes = total) is the server's contract. No
 *  Shipping charges or Return fees rows: the ledger holds product lines
 *  only, and Square has no shipping — the definition says so instead of
 *  the card pretending. */
export function SalesBreakdownCard({
  current,
  comparison,
  currency,
}: {
  current: SalesSummaryWindow;
  comparison: SalesSummaryWindow;
  currency: string;
}) {
  const rows: { label: string; ty: number; ly: number }[] = [
    {
      label: "Product gross sales",
      ty: current.grossCents,
      ly: comparison.grossCents,
    },
    {
      label: "Discounts",
      ty: current.discountCents,
      ly: comparison.discountCents,
    },
    {
      label: "Sales reversals",
      ty: current.reversalCents,
      ly: comparison.reversalCents,
    },
    { label: "Net sales", ty: current.netCents, ly: comparison.netCents },
    { label: "Taxes", ty: current.taxCents, ly: comparison.taxCents },
    {
      label: "Product sales with tax",
      ty: current.totalCents,
      ly: comparison.totalCents,
    },
  ];

  return (
    <s-section accessibilityLabel="Sales calculation">
      <style>{SUMMARY_STYLES}</style>
      <s-stack direction="block" gap="small-200">
        <DefinedHeading
          text="Sales calculation"
          definition="Net sales is product gross sales minus discounts and sales reversals. Product sales including tax adds taxes. It excludes shipping, tips, and gift cards."
        />
        <div>
          {rows.map((row) => (
            <div key={row.label} className="analytics-breakdown-row">
              <s-text color="subdued">{row.label}</s-text>
              <span className="analytics-breakdown-figures">
                <span className="analytics-breakdown-value">
                  {formatMoney(row.ty, currency)}
                </span>
                <Delta changePct={percentChange(row.ty, row.ly)} />
              </span>
            </div>
          ))}
        </div>
        <s-text color="subdued">
          Product, category, and average-order reports use net sales.
        </s-text>
      </s-stack>
    </s-section>
  );
}

/** Reported sales split by channel, in the landing page's bar style: the
 *  period total and its delta up top, ONE horizontal bar whose segments
 *  are proportional (Shopify first, then Square), and the tight legend
 *  underneath. `rows` arrive already narrowed to the page's channel
 *  filter, so bar, total, and legend always describe the same money. */
export function SalesByChannelCard({
  rows,
  currency,
}: {
  rows: { source: ChannelSales["source"]; ty: number; ly: number }[];
  currency: string;
}) {
  const totalTy = rows.reduce((sum, row) => sum + row.ty, 0);
  const totalLy = rows.reduce((sum, row) => sum + row.ly, 0);
  // Shared scale: the biggest channel's bar runs full width and the other
  // is proportional to it; min-inline-size keeps a zero channel visible.
  const maxSales = Math.max(1, ...rows.map((row) => row.ty));

  return (
    <s-section accessibilityLabel="Reported sales by channel">
      <style>{SUMMARY_STYLES}</style>
      <div className="analytics-channel-card">
        <DefinedHeading
          text="Reported sales by channel"
          definition="Shopify uses Total sales. Square uses Gross sales. The combined value adds these provider dashboard metrics."
        />
        <s-stack direction="inline" gap="small-200" alignItems="baseline">
          <span className="analytics-summary-value">
            {formatMoney(totalTy, currency)}
          </span>
          <Delta changePct={percentChange(totalTy, totalLy)} />
        </s-stack>
        <div className="analytics-stacked-bars">
          {rows.map((row) => (
            <div
              key={row.source}
              className="analytics-stacked-bar-fill"
              title={`${CHANNEL_META[row.source].label} · ${formatMoney(row.ty, currency)}`}
              style={{
                background: CHANNEL_META[row.source].color,
                inlineSize: `${((Math.max(0, row.ty) / maxSales) * 100).toFixed(2)}%`,
              }}
            />
          ))}
        </div>
        <div className="analytics-channel-card-legend">
          <div className="analytics-legend-table">
            {rows.map((row) => (
              <Fragment key={row.source}>
                <span className="analytics-legend-name">
                  <span
                    className="analytics-donut-legend-dot"
                    style={{ background: CHANNEL_META[row.source].color }}
                  />
                  <span className="analytics-legend-label">
                    <span>{CHANNEL_META[row.source].label}</span>
                    <span className="analytics-legend-metric">
                      {row.source === "SHOPIFY" ? "Total sales" : "Gross sales"}
                    </span>
                  </span>
                </span>
                <span className="analytics-legend-value">
                  {formatMoney(row.ty, currency)}
                  <Delta changePct={percentChange(row.ty, row.ly)} />
                </span>
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    </s-section>
  );
}

// Slice palette for breakdown donuts, biggest slice first (rows arrive
// sorted). Starts on the house Shopify blue and Square purple so the first
// two slices echo the channel colors.
const DONUT_PALETTE = [
  "rgb(19, 172, 240)",
  "#7856d8",
  "#5c6ac4",
  "#c05bd0",
  "#36c98e",
  "#f4b400",
  "#d9822b",
  "#9aa4ad",
];

/** Native-Analytics style breakdown donut: ring on the left with the total
 *  and its delta in the hole, a legend on the right naming each slice with
 *  its value and delta. Legend caps at four rows plus "+N more"; every row
 *  still gets its slice. */
export function DonutBreakdownCard({
  heading,
  definition,
  rows,
  currency,
  emptyLabel,
}: {
  heading: string;
  definition: string;
  /** Sorted rows; a row may pin its own color (the channel card does),
   *  otherwise the palette assigns by rank. */
  rows: (BreakdownRow & { color?: string })[];
  currency: string;
  emptyLabel: string;
}) {
  // Recharts measures the DOM, so it renders client-only behind a mount
  // gate, same as the line chart.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  const totalTy = rows.reduce((sum, row) => sum + row.ty, 0);
  const totalLy = rows.reduce((sum, row) => sum + row.ly, 0);

  const colored = rows.map((row, index) => ({
    ...row,
    color: row.color ?? DONUT_PALETTE[index % DONUT_PALETTE.length],
  }));
  // A pie slice cannot be negative; a bucket whose returns exceeded its
  // sales keeps its legend row but vanishes from the ring.
  const slices = colored
    .map((row) => ({ ...row, value: Math.max(0, row.ty) }))
    .filter((slice) => slice.value > 0);
  const empty = slices.length === 0;
  const data = empty ? [{ key: "none", value: 1, color: DONUT_EMPTY }] : slices;

  const LEGEND_LIMIT = 4;
  const legendRows = colored.slice(0, LEGEND_LIMIT);
  const moreCount = colored.length - legendRows.length;

  return (
    <s-section accessibilityLabel={heading}>
      <style>{SUMMARY_STYLES}</style>
      <s-stack direction="block" gap="small-200">
        <DefinedHeading text={heading} definition={definition} />
        {rows.length === 0 ? (
          <s-box paddingBlockStart="small-200">
            <s-text color="subdued">{emptyLabel}</s-text>
          </s-box>
        ) : (
          <div className="analytics-donut-split">
            <div className="analytics-donut-split-chart">
              {ready && (
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={data}
                      dataKey="value"
                      nameKey="key"
                      innerRadius="72%"
                      outerRadius="92%"
                      startAngle={90}
                      endAngle={-270}
                      paddingAngle={empty ? 0 : 2}
                      stroke="none"
                      isAnimationActive={false}
                    >
                      {data.map((slice) => (
                        <Cell key={slice.key} fill={slice.color} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>
              )}
              <div className="analytics-donut-center">
                <span className="analytics-donut-total">
                  {compactMoney(totalTy, currency)}
                </span>
                <Delta changePct={percentChange(totalTy, totalLy)} />
              </div>
            </div>
            <div className="analytics-legend-table">
              {legendRows.map((row) => (
                <Fragment key={row.key}>
                  <span className="analytics-legend-name">
                    <span
                      className="analytics-donut-legend-dot"
                      style={{ background: row.color }}
                    />
                    <span className="analytics-legend-label">
                      <span title={row.label}>{row.label}</span>
                      {row.metricLabel && (
                        <span className="analytics-legend-metric">
                          {row.metricLabel}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="analytics-legend-value">
                    {formatMoney(row.ty, currency)}
                    <Delta changePct={percentChange(row.ty, row.ly)} />
                  </span>
                </Fragment>
              ))}
              {moreCount > 0 && (
                <span className="analytics-legend-more">+{moreCount} more</span>
              )}
            </div>
          </div>
        )}
      </s-stack>
    </s-section>
  );
}

/** A native-style top-N list: per row, the current window's bar with its
 *  value and delta, and the comparison window's paler bar underneath. Bars
 *  share one scale across the whole list. */
export function TopSalesListCard({
  heading,
  definition,
  rows,
  currency,
  emptyLabel,
  action,
}: {
  heading: string;
  definition: string;
  rows: BreakdownRow[];
  currency: string;
  emptyLabel: string;
  /** Optional button at the heading's far edge (e.g. Connect categories). */
  action?: { label: string; href: string };
}) {
  const max = Math.max(1, ...rows.flatMap((row) => [row.ty, row.ly]));
  // The fill scales against the line MINUS a reserved text lane, so a
  // full-length bar plus its value and delta still fit inside the card
  // instead of pushing the text past the padding.
  const width = (value: number) =>
    `calc((100% - 140px) * ${(Math.max(0, value) / max).toFixed(4)})`;

  return (
    <s-section accessibilityLabel={heading}>
      <style>{SUMMARY_STYLES}</style>
      <div className="analytics-card-hover-scope">
        <s-stack direction="block" gap="small-200">
          <DefinedHeading
            text={heading}
            definition={definition}
            action={action}
          />
          {rows.length === 0 ? (
            <s-box paddingBlockStart="small-200">
              <s-text color="subdued">{emptyLabel}</s-text>
            </s-box>
          ) : (
            <div>
              {rows.map((row) => (
                <div key={row.key} className="analytics-bar-row">
                  <div className="analytics-bar-label">{row.label}</div>
                  <div className="analytics-bar-line">
                    <div
                      className="analytics-bar-fill"
                      style={{
                        background: BAR_CURRENT,
                        inlineSize: width(row.ty),
                      }}
                    />
                    <span className="analytics-bar-value">
                      {wholeMoney(row.ty, currency)}
                    </span>
                    <Delta changePct={percentChange(row.ty, row.ly)} />
                  </div>
                  <div className="analytics-bar-line analytics-bar-line--comparison">
                    <div
                      className="analytics-bar-fill"
                      style={{
                        background: BAR_COMPARISON,
                        inlineSize: width(row.ly),
                      }}
                    />
                    <span className="analytics-bar-value">
                      {wholeMoney(row.ly, currency)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </s-stack>
      </div>
    </s-section>
  );
}
