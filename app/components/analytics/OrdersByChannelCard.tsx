import type { ChannelSales } from "../../.server/analytics/aggregate";

// "Total orders" in the native Marketing page's traffic-type style: a dot
// legend with each channel's order count, then one stacked horizontal bar
// whose segments are proportional to orders. Both channels always show in
// the legend; a channel with no orders keeps a minimum-width sliver, like
// the native bar's smallest traffic types.

const CHANNEL_META: Record<
  ChannelSales["source"],
  { label: string; color: string }
> = {
  SHOPIFY: { label: "Shopify", color: "rgb(19, 172, 240)" },
  SQUARE: { label: "Square", color: "#7856d8" },
};

/** Inlined — route-imported CSS files can fail to apply in the
 *  embedded-admin dev session. */
const CHANNEL_CARD_STYLES = `
.analytics-channel-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
  /* Matches the sales card's heading-to-number spacing (stack gap plus its
     hairline spacer). */
  margin-block-start: 10px;
}
.analytics-channel-legend-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #616161;
  font-size: 13px;
}
.analytics-channel-legend-dot {
  inline-size: 8px;
  block-size: 8px;
  border-radius: 999px;
  flex-shrink: 0;
}
.analytics-channel-legend-value {
  margin-block-start: 2px;
  padding-inline-start: 14px;
  color: #303030;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.analytics-channel-bar {
  display: flex;
  gap: 3px;
  block-size: 56px;
  margin-block-start: 16px;
}
.analytics-channel-segment {
  min-inline-size: 6px;
}
`;

export function OrdersByChannelCard({ rows }: { rows: ChannelSales[] }) {
  const total = rows.reduce((sum, row) => sum + Math.max(row.orders, 0), 0);

  return (
    <s-section accessibilityLabel="Total orders">
      <style>{CHANNEL_CARD_STYLES}</style>
      {/* The dotted underline marks "this has a definition", same as the
          native metric headings; hovering opens the tooltip. The span
          restates the native heading weight (650) because wrapped text
          misses s-text's own styling. */}
      <s-text type="strong" interestFor="total-orders-definition">
        <span
          style={{
            fontWeight: 650,
            borderBlockEnd: "2px dotted #cccccc",
            paddingBlockEnd: "1px",
          }}
        >
          Total orders
        </span>
      </s-text>
      <s-tooltip id="total-orders-definition">
        Orders from Shopify and Square in the selected period.
      </s-tooltip>
      <div className="analytics-channel-legend">
        {rows.map((row) => {
          const meta = CHANNEL_META[row.source];
          return (
            <div key={row.source}>
              <span className="analytics-channel-legend-name">
                <span
                  className="analytics-channel-legend-dot"
                  style={{ background: meta.color }}
                />
                {meta.label}
              </span>
              <div className="analytics-channel-legend-value">
                {row.orders.toLocaleString("en-US")}
              </div>
            </div>
          );
        })}
      </div>
      {total > 0 ? (
        <div className="analytics-channel-bar">
          {rows.map((row) => (
            <div
              key={row.source}
              className="analytics-channel-segment"
              title={`${CHANNEL_META[row.source].label} · ${row.orders.toLocaleString("en-US")} ${row.orders === 1 ? "order" : "orders"}`}
              style={{
                background: CHANNEL_META[row.source].color,
                flexGrow: Math.max(row.orders, 0),
              }}
            />
          ))}
        </div>
      ) : (
        <s-box paddingBlockStart="base">
          <s-text color="subdued">No orders in this period.</s-text>
        </s-box>
      )}
    </s-section>
  );
}
