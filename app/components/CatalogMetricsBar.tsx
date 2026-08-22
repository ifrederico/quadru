import { Fragment, useState } from "react";

import "../styles/catalog-metrics-bar.css";

/** Client-side shape of a metrics-bar segment; the server builds these in
 *  app/.server/catalog-overview.ts (CatalogMetric). */
export interface MetricsBarMetric {
  view: string;
  label: string;
  definition: string;
  count: number;
  deltas: {
    today: number | null;
    last7: number | null;
    last30: number | null;
  };
}

export type MetricsBarRange = keyof MetricsBarMetric["deltas"];

// The popover spells out "Last 7 days"; the pill shows the short form
// ("7 days"), like the admin's picker, so the bar barely changes width
// when the range changes.
const RANGE_OPTIONS: Array<{
  value: MetricsBarRange;
  label: string;
  pillLabel: string;
}> = [
  { value: "today", label: "Today", pillLabel: "Today" },
  { value: "last7", label: "Last 7 days", pillLabel: "7 days" },
  { value: "last30", label: "Last 30 days", pillLabel: "30 days" },
];

const RANGE_POPOVER_ID = "metrics-range-popover";

/** Popover option rows, native-menu style: the checkmark column is invisible
 *  until the row is selected, and ghosts in on hover so the slot reads as
 *  "the mark goes here". Selected labels bold to 600, matching the admin's
 *  own single-select menus (pattern lifted from shopify-classes). Inlined —
 *  route-imported CSS files can fail to apply in the embedded-admin dev
 *  session; every popover using these rows renders this block itself. */
export const POPOVER_OPTION_STYLES = `
.popover-option {
  display: flex;
  align-items: center;
  gap: 6px;
}
.popover-option-check {
  display: inline-flex;
  visibility: hidden;
}
.popover-option-check-selected,
s-clickable:hover .popover-option-check {
  visibility: visible;
}
.popover-option-label-selected {
  font-weight: 600;
}
`;

/** One row of the range popover: a radio dot like the native picker's,
 *  nothing more — the ranges describe themselves. */
function RangeOption({
  option,
  selected,
  onChange,
  popoverId = RANGE_POPOVER_ID,
}: {
  option: (typeof RANGE_OPTIONS)[number];
  selected: boolean;
  onChange: (value: MetricsBarRange) => void;
  popoverId?: string;
}) {
  return (
    <s-clickable
      commandFor={popoverId}
      command="--hide"
      onClick={() => onChange(option.value)}
      paddingInline="small-200"
      paddingBlock="small-400"
      borderRadius="base"
    >
      <span className="popover-option">
        <span
          className={`popover-option-check${
            selected ? " popover-option-check-selected" : ""
          }`}
        >
          <s-icon type="check" color={selected ? undefined : "subdued"} />
        </span>
        <span
          className={selected ? "popover-option-label-selected" : undefined}
        >
          {option.label}
        </span>
      </span>
    </s-clickable>
  );
}

/** One metrics bar instead of separate cards, like the admin's Orders
 *  analytics bar: a calendar range picker, then hairline-divided segments
 *  in a single card, each a clickable shortcut to its view. On the Catalog
 *  page segments switch the view in place; on Home they navigate to the
 *  Catalog. The active view is shown by the toolbar pill rather than a
 *  stuck highlight here. */
export function CatalogMetricsBar({
  metrics,
  onSelect,
}: {
  metrics: MetricsBarMetric[];
  onSelect: (view: string) => void;
}) {
  const [range, setRange] = useState<MetricsBarRange>("last7");
  // Pressed look while the popover is open, same as the toolbar pills.
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false);
  const rangeLabel =
    RANGE_OPTIONS.find((option) => option.value === range)?.pillLabel ?? "";

  return (
    // Hidden on phones via catalog-metrics-bar.css, like the native admin's
    // analytics bar. The inner box carries the gap between the bar and
    // whatever renders below it, so the gap disappears along with the bar.
    <div className="catalog-metrics-bar">
      <style>{POPOVER_OPTION_STYLES}</style>
      <s-box paddingBlockEnd="base">
        <s-section padding="none" accessibilityLabel="Catalog summary">
          {/* Range picker, divider, then metric segments with dividers between;
          on narrow containers the bar collapses to a single column. The
          s-query-container makes the @container value live — without it the
          query silently never applies. */}
          <s-query-container>
            <s-grid
              gridTemplateColumns={`@container (inline-size <= 640px) 1fr, auto auto ${metrics
                .map(() => "1fr")
                .join(" auto ")}`}
              alignItems="stretch"
            >
              {/* Same wrapper-and-clickable shape as the metric segments, so the
            hover highlight covers the whole cell instead of hugging the
            label; the inner stack centers the single line vertically. */}
              {
                <s-box padding="small-300">
                  <s-clickable
                    commandFor={RANGE_POPOVER_ID}
                    accessibilityLabel="Change the comparison range"
                    borderRadius="base"
                    blockSize="100%"
                  >
                    {/* The pressed background lives on this opaque inner box (which
                also carries the padding) rather than on the clickable, so
                while the popover is open it hides the clickable's own hover
                overlay — hovering the open pill doesn't double-darken. */}
                    <s-box
                      paddingInline="small-100"
                      paddingBlock="small-300"
                      borderRadius="base"
                      blockSize="100%"
                      background={rangeMenuOpen ? "strong" : undefined}
                    >
                      <s-stack
                        direction="block"
                        justifyContent="center"
                        blockSize="100%"
                      >
                        <s-stack
                          direction="inline"
                          gap="small-200"
                          alignItems="center"
                        >
                          <s-icon type="calendar" />
                          {/* Every option's label is stacked invisibly in the same
                      grid cell, so the pill is always as wide as the widest
                      one ("30 days") and never resizes on selection — the
                      width comes from the content, not a tuned pixel
                      value. */}
                          <s-text>
                            <span style={{ display: "inline-grid" }}>
                              {RANGE_OPTIONS.map((option) => (
                                <span
                                  key={option.value}
                                  style={{
                                    gridArea: "1 / 1",
                                    visibility: "hidden",
                                  }}
                                  aria-hidden="true"
                                >
                                  {option.pillLabel}
                                </span>
                              ))}
                              <span style={{ gridArea: "1 / 1" }}>
                                {rangeLabel}
                              </span>
                            </span>
                          </s-text>
                        </s-stack>
                      </s-stack>
                    </s-box>
                  </s-clickable>
                  <s-popover
                    id={RANGE_POPOVER_ID}
                    onShow={() => setRangeMenuOpen(true)}
                    onHide={() => setRangeMenuOpen(false)}
                  >
                    <s-box padding="small-400">
                      <s-stack direction="block" gap="small-500">
                        {RANGE_OPTIONS.map((option) => (
                          <RangeOption
                            key={option.value}
                            option={option}
                            selected={option.value === range}
                            onChange={setRange}
                          />
                        ))}
                      </s-stack>
                    </s-box>
                  </s-popover>
                </s-box>
              }
              <s-divider direction="block" />
              {metrics.map((metric, index) => {
                const delta = metric.deltas[range];
                return (
                  <Fragment key={metric.label}>
                    {index > 0 && <s-divider direction="block" />}
                    {/* The wrapper padding insets the hover highlight 6px from
                  the card edges, matching the native metrics bar; with
                  the inner gap this puts the segment at 68px tall. */}
                    <s-box padding="small-300">
                      <s-clickable
                        paddingInline="small-100"
                        paddingBlock="small-300"
                        borderRadius="base"
                        accessibilityLabel={`Show ${metric.label.toLowerCase()} products`}
                        onClick={() => onSelect(metric.view)}
                      >
                        <s-stack direction="block" gap="small-400">
                          {/* The dotted underline marks "this has a definition",
                        same as the native metric headings; hovering the
                        label opens the tooltip. */}
                          <s-box>
                            <s-text
                              type="strong"
                              interestFor={`metric-def-${metric.view}`}
                            >
                              <span
                                style={{
                                  // The native metric headings sit at 650, a
                                  // notch bolder than s-text's "strong".
                                  fontWeight: 650,
                                  borderBlockEnd: "2px dotted #cccccc",
                                  paddingBlockEnd: "1px",
                                }}
                              >
                                {metric.label}
                              </span>
                            </s-text>
                          </s-box>
                          {/* Text-only content: element children (stacks, even
                        styled spans) keep the tooltip from opening at
                        all. The label right above serves as the title. */}
                          <s-tooltip id={`metric-def-${metric.view}`}>
                            {metric.definition}
                          </s-tooltip>
                          <s-stack
                            direction="inline"
                            gap="small-300"
                            alignItems="baseline"
                          >
                            <s-heading>{metric.count}</s-heading>
                            {/* Change against the picked range's baseline; the em
                          dash means no change (or no history yet). Diagonal
                          arrows, small and bold, matching the native trend
                          indicator. */}
                            <s-text color="subdued">
                              <span
                                style={{ fontSize: "10px", fontWeight: 800 }}
                              >
                                {delta !== null && delta > 0
                                  ? `↗ ${delta}`
                                  : delta !== null && delta < 0
                                    ? `↘ ${Math.abs(delta)}`
                                    : "—"}
                              </span>
                            </s-text>
                          </s-stack>
                        </s-stack>
                      </s-clickable>
                    </s-box>
                  </Fragment>
                );
              })}
            </s-grid>
          </s-query-container>
        </s-section>
      </s-box>
    </div>
  );
}
