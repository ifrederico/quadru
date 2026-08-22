import { useEffect, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from "recharts";
import type {
  NameType,
  ValueType,
} from "recharts/types/component/DefaultTooltipContent";

import type { ChartPoint } from "../../.server/analytics/aggregate";

/** The card's chart chrome, inlined: route-imported CSS files can fail to
 *  apply in the embedded-admin dev session, and this card renders on Home as
 *  well as Analytics. Values shadow Polaris tokens by eye where no token is
 *  exposed to plain CSS. */
const CHART_CARD_STYLES = `
.analytics-chart-frame {
  /* 250, not 240: the chart's 10px bottom margin comes out of new space
   * rather than out of the plot. */
  block-size: 250px;
  inline-size: 100%;
}
.analytics-chart-placeholder {
  block-size: 100%;
  border-radius: 8px;
  background: linear-gradient(90deg, #f6f6f7 25%, #eeeeef 50%, #f6f6f7 75%);
  background-size: 200% 100%;
  animation: analytics-shimmer 1.2s ease-in-out infinite;
}
@keyframes analytics-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.analytics-metric-value {
  color: #202223;
  font-size: 34px;
  font-weight: 650;
  letter-spacing: 0;
  line-height: 1;
}
@media (max-width: 490px) {
  .analytics-metric-value {
    font-size: 28px;
  }
}
/* The minimal (native-Marketing) card keeps its number quiet so the
   sparkline stays the focus. */
.analytics-metric-value--small {
  font-size: 20px;
}
@media (max-width: 490px) {
  .analytics-metric-value--small {
    font-size: 20px;
  }
}
.analytics-legend {
  display: flex;
  flex-flow: row wrap;
  justify-content: center;
  margin-block-start: 16px;
  font-size: 11px;
  color: #70707b;
}
.analytics-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding-inline-end: 8px;
  white-space: nowrap;
}
.analytics-legend-dot {
  inline-size: 8px;
  block-size: 8px;
  border-radius: 999px;
  flex-shrink: 0;
}
.analytics-delta {
  font-size: 13px;
  font-weight: 600;
}
.analytics-tooltip {
  background: #ffffff;
  border: 1px solid #e1e3e5;
  border-radius: 8px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  padding: 8px 10px;
  font-size: 12px;
  color: #202223;
}
.analytics-tooltip-title {
  font-weight: 600;
  margin-block-end: 4px;
}
.analytics-tooltip-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-block: 1px;
}
.analytics-tooltip-swatch {
  inline-size: 8px;
  block-size: 8px;
  border-radius: 2px;
  flex-shrink: 0;
}
.analytics-tooltip-name {
  color: #616161;
}
.analytics-tooltip-value {
  margin-inline-start: auto;
  font-variant-numeric: tabular-nums;
  padding-inline-start: 12px;
}
`;

// Total-sales-over-time line card, styled to match skuweld's charts (the
// house look): one axis, 2px lines, recessive horizontal-only grid, hover
// crosshair + tooltip, a centered dot legend naming both windows. The
// comparison window is the same hue at half alpha plus a dashed stroke, so
// the two windows stay distinguishable without color perception.
const CHART_CURRENT = "rgb(19, 172, 240)";
const CHART_COMPARISON = "rgba(10, 151, 213, 0.5)";
const CHART_COMPARISON_SOLID = CHART_COMPARISON;
const DELTA_UP = "#078d4e";
const DELTA_DOWN = "#8e1f0b";

// Money renders from integer cents with the SHOP's currency, no assumption
// of dollars anywhere. Exported for the summary cards, so every money string
// on Analytics comes off the same formatter.
export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

export function compactMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(cents / 100);
}

// Fixed "nice" y-scale: [0, s, 2s, 3s] with the step chosen so the max
// fits — stable axes instead of recharts' jumpy auto-domain. Negative days
// (returns exceeding sales) are handled by MATERIALITY, not by reflex:
// clipping them at zero would draw a chart that disagrees with the printed
// total, but a −$50 blip must not buy a whole empty −$2K row either. So a
// negative worth at least half a step earns real tick rows below zero, and
// anything smaller just nudges the domain floor under the baseline — the
// dip stays visible, the axis stays anchored at $0.
const STEP_MULTIPLIERS = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10];

export function moneyAxis(
  points: ChartPoint[],
  /** Smallest step to consider: 100 for money (cents → $1 steps), 1 for
   *  plain counts. */
  startMagnitude = 100,
): {
  ticks: number[];
  min: number;
  max: number;
} {
  const maxValue = Math.max(0, ...points.map((p) => Math.max(p.ty, p.ly)));
  const minValue = Math.min(0, ...points.map((p) => Math.min(p.ty, p.ly)));
  if (maxValue === 0 && minValue === 0) {
    return {
      ticks: [0, startMagnitude, 2 * startMagnitude, 3 * startMagnitude],
      min: 0,
      max: 3 * startMagnitude,
    };
  }
  let magnitude = startMagnitude;
  for (;;) {
    for (const multiplier of STEP_MULTIPLIERS) {
      const step = magnitude * multiplier;
      if (3 * step >= maxValue && 3 * step >= -minValue) {
        if (-minValue >= step / 2) {
          // Materially negative: give it whole labeled rows.
          const negSteps = Math.ceil(-minValue / step);
          const ticks: number[] = [];
          for (let i = -negSteps; i <= 3; i += 1) ticks.push(i * step);
          return { ticks, min: -negSteps * step, max: 3 * step };
        }
        // Zero or trivially negative: axis starts at $0; a tiny dip keeps
        // just enough floor to render without a phantom negative tick.
        return {
          ticks: [0, step, 2 * step, 3 * step],
          min: minValue,
          max: 3 * step,
        };
      }
    }
    magnitude *= 10;
  }
}

// Thin the x labels so they never collide. Point count alone is not enough:
// a 30-day range at a narrow embedded-admin width still crowds 8 labels into
// 320px. Target one label per ~115px of container width, 3 to 10, so the
// axis thins as the frame narrows. chartWidth 0 is the pre-measure render —
// fall through to recharts' own preserveEnd spacing rather than guessing.
function xTicks(
  points: ChartPoint[],
  chartWidth: number,
): string[] | undefined {
  if (points.length < 28 || chartWidth <= 0) return undefined;
  const target = Math.max(3, Math.min(10, Math.floor(chartWidth / 115)));
  const every = Math.max(1, Math.ceil(points.length / target));
  // Distribute from the END backwards so the range's final date is always
  // labeled — on a rolling window that endpoint (today) is the anchor a
  // reader orients by, and forward-stepping could leave up to every-1
  // trailing days unlabeled.
  const picked: string[] = [];
  for (let index = points.length - 1; index >= 0; index -= every) {
    picked.push(points[index].label);
  }
  return picked.reverse();
}

// Exported for the summary cards: one arrow style, one pair of delta
// colors, everywhere on Analytics. Callers style .analytics-delta.
export function DeltaBadge({ changePct }: { changePct: number | null }) {
  if (changePct === null) return null;
  const up = changePct >= 0;
  const percent = `${Math.abs(changePct * 100).toFixed(1)}%`;
  return (
    <span
      className="analytics-delta"
      style={{ color: up ? DELTA_UP : DELTA_DOWN }}
      title={`${up ? "Increase" : "Decrease"} of ${percent} vs comparison`}
    >
      {up ? "↑" : "↓"} {percent}
    </span>
  );
}

function MoneyTooltip({
  active,
  payload,
  formatValue,
}: TooltipContentProps<ValueType, NameType> & {
  formatValue: (value: number) => string;
}) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload as ChartPoint | undefined;
  return (
    <div className="analytics-tooltip">
      <div className="analytics-tooltip-title">{point?.label}</div>
      {payload.map((entry) => (
        <div key={String(entry.name)} className="analytics-tooltip-row">
          <span
            className="analytics-tooltip-swatch"
            style={{
              // The half-alpha comparison colour vanishes at 8px on white;
              // chips use the pre-blended solid of the same pixel value.
              background:
                entry.color === CHART_COMPARISON
                  ? CHART_COMPARISON_SOLID
                  : entry.color,
            }}
          />
          <span className="analytics-tooltip-name">{String(entry.name)}</span>
          <span className="analytics-tooltip-value">
            {formatValue(Number(entry.value ?? 0))}
          </span>
        </div>
      ))}
    </div>
  );
}

export function SalesOverTimeCard({
  points,
  totalTy,
  totalLy,
  changePct,
  rangeLabel,
  comparisonLabel,
  currency = "USD",
  heading = "Reported sales over time",
  unit = "money",
  compact = false,
  minimal = false,
  definition,
}: {
  points: ChartPoint[];
  totalTy: number;
  totalLy: number;
  changePct: number | null;
  rangeLabel: string;
  comparisonLabel: string;
  /** Required for unit "money"; unused for counts. */
  currency?: string;
  heading?: string;
  /** "money" values are integer cents; "count" values are plain integers
   *  (Total orders). Drives every formatter and the axis's smallest step. */
  unit?: "money" | "count";
  /** Shorter chart frame for dashboard rows that pair this card with
   *  another (the native Marketing page's proportions). */
  compact?: boolean;
  /** The native Marketing card's bare look: just the two lines — no axes,
   *  no grid, no legend. The tooltip stays for reading exact days. */
  minimal?: boolean;
  /** When present, the heading wears the native dotted "this has a
   *  definition" underline and this text opens as its tooltip. */
  definition?: string;
}) {
  // Recharts measures the DOM, so it renders client-only behind a mount
  // gate; the placeholder holds the layout to avoid a hydration mismatch.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  // The measured container width drives x-label thinning. It arrives one
  // frame after mount (recharts only calls onResize from its ResizeObserver,
  // not from the initial getBoundingClientRect), so 0 is a real state and
  // xTicks handles it.
  const [chartWidth, setChartWidth] = useState(0);

  const count = unit === "count";
  // Stable per-heading id for the definition tooltip pairing.
  const chartId = heading.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const formatValue = count
    ? (value: number) => new Intl.NumberFormat("en-US").format(value)
    : (value: number) => formatMoney(value, currency);
  const formatAxisValue = count
    ? (value: number) =>
        new Intl.NumberFormat("en-US", { notation: "compact" }).format(value)
    : (value: number) => compactMoney(value, currency);

  const axis = moneyAxis(points, count ? 1 : 100);
  const ticks = xTicks(points, chartWidth);

  // The minimal (native-Marketing) look doesn't anchor to zero: the domain
  // hugs the data with a little padding below and generous headroom above,
  // so the baseline rides low in the frame and spikes rise from it.
  const values = points.flatMap((point) => [point.ty, point.ly]);
  const dataMin = values.length ? Math.min(...values) : 0;
  const dataMax = values.length ? Math.max(...values) : 0;
  const span = dataMax - dataMin || Math.abs(dataMax) || 1;
  const minimalDomain: [number, number] = [
    dataMin - span * 0.35,
    dataMax + span * 0.5,
  ];

  return (
    // A real s-section, not a border+radius s-box lookalike: only the
    // section renders the admin's true card chrome (shadow and radius).
    <s-section accessibilityLabel={heading}>
      <style>{CHART_CARD_STYLES}</style>
      <s-stack gap="small-200">
        {/* Heading left, delta right — the change-vs-comparison lives at the
            card's far edge so the metric row underneath stays quiet. */}
        <div
          style={{
            display: "flex",
            alignItems: "baseline",
            justifyContent: "space-between",
            gap: "8px",
          }}
        >
          {/* The dotted underline marks "this has a definition", same as
              the native metric headings; hovering opens the tooltip (paired
              by id below, outside the flex row so space-between only sees
              heading and delta). The span restates the native heading
              weight (650) because wrapped text misses s-text's styling. */}
          {definition ? (
            <s-text type="strong" interestFor={`${chartId}-definition`}>
              <span
                style={{
                  fontWeight: 650,
                  borderBlockEnd: "2px dotted #cccccc",
                  paddingBlockEnd: "1px",
                }}
              >
                {heading}
              </span>
            </s-text>
          ) : (
            <s-heading>{heading}</s-heading>
          )}
          <DeltaBadge changePct={changePct} />
        </div>
        {definition ? (
          <s-tooltip id={`${chartId}-definition`}>{definition}</s-tooltip>
        ) : null}
        <s-stack direction="inline" gap="small-200" alignItems="baseline">
          <span
            className={`analytics-metric-value${
              minimal ? " analytics-metric-value--small" : ""
            }`}
          >
            {formatValue(totalTy)}
          </span>
          <s-text color="subdued">vs {formatValue(totalLy)} comparison</s-text>
        </s-stack>

        <div
          className="analytics-chart-frame"
          style={
            minimal
              ? { blockSize: "90px" }
              : compact
                ? { blockSize: "160px" }
                : undefined
          }
        >
          {ready ? (
            <ResponsiveContainer
              width="100%"
              height="100%"
              onResize={(width) =>
                setChartWidth((current) =>
                  Math.abs(current - width) < 1 ? current : width,
                )
              }
            >
              <LineChart
                data={points}
                margin={
                  minimal
                    ? { top: 6, right: 4, bottom: 6, left: 4 }
                    : { top: 10, right: 18, bottom: 10, left: 0 }
                }
              >
                {!minimal && (
                  <CartesianGrid stroke="#ebedf0" vertical={false} />
                )}
                {!minimal && (
                  <XAxis
                    dataKey="label"
                    axisLine={false}
                    tickLine={false}
                    tickMargin={14}
                    interval={ticks ? 0 : "preserveEnd"}
                    ticks={ticks}
                    minTickGap={24}
                    tick={{ fontSize: 12, fill: "#616161" }}
                  />
                )}
                {minimal ? (
                  <YAxis hide domain={minimalDomain} />
                ) : (
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    width={56}
                    domain={[axis.min, axis.max]}
                    ticks={axis.ticks}
                    tickFormatter={formatAxisValue}
                    tick={{ fontSize: 12, fill: "#616161" }}
                  />
                )}
                <Tooltip
                  cursor={{ stroke: CHART_COMPARISON, strokeWidth: 1 }}
                  content={(props) => (
                    <MoneyTooltip {...props} formatValue={formatValue} />
                  )}
                />
                <Line
                  type="natural"
                  dataKey="ly"
                  name={comparisonLabel}
                  stroke={CHART_COMPARISON}
                  strokeWidth={minimal ? 1.5 : 2}
                  strokeDasharray="4 7"
                  dot={false}
                  activeDot={{ r: 3.5, strokeWidth: 0, fill: CHART_COMPARISON }}
                  isAnimationActive={false}
                />
                <Line
                  type="natural"
                  dataKey="ty"
                  name={rangeLabel}
                  stroke={CHART_CURRENT}
                  strokeWidth={minimal ? 1.5 : 2}
                  dot={false}
                  activeDot={{ r: 3.5, strokeWidth: 0, fill: CHART_CURRENT }}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="analytics-chart-placeholder" />
          )}
        </div>

        {!minimal && (
          <div className="analytics-legend">
            <span className="analytics-legend-item">
              <span
                className="analytics-legend-dot"
                style={{ background: CHART_CURRENT }}
              />
              {rangeLabel}
            </span>
            <span className="analytics-legend-item">
              <span
                className="analytics-legend-dot"
                style={{ background: CHART_COMPARISON_SOLID }}
              />
              {comparisonLabel}
            </span>
          </div>
        )}
      </s-stack>
    </s-section>
  );
}
