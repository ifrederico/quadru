import { POPOVER_OPTION_STYLES } from "../CatalogMetricsBar";

// Analytics-style channel filter: a channels button labeled with the current
// selection, opening the checkmark-row popover. The selection rides in the
// page URL (?channel=), resolved by the page loader.

export type SalesChannelFilter = "all" | "shopify" | "square";

const CHANNEL_POPOVER_ID = "analytics-channel-popover";
const CHANNEL_OPTIONS: { value: SalesChannelFilter; label: string }[] = [
  { value: "all", label: "All channels" },
  { value: "shopify", label: "Shopify" },
  { value: "square", label: "Square" },
];

/** Loader-side twin of the picker: ?channel= → a validated selection. */
export function resolveChannel(value: string | null): SalesChannelFilter {
  return value === "shopify" || value === "square" ? value : "all";
}

export function ChannelPicker({
  channel,
  onChange,
}: {
  channel: SalesChannelFilter;
  onChange: (value: SalesChannelFilter) => void;
}) {
  const label =
    CHANNEL_OPTIONS.find((option) => option.value === channel)?.label ?? "";

  return (
    <>
      <style>{POPOVER_OPTION_STYLES}</style>
      <s-button
        icon="channels"
        commandFor={CHANNEL_POPOVER_ID}
        command="--toggle"
      >
        {label}
      </s-button>
      <s-popover id={CHANNEL_POPOVER_ID}>
        <s-box padding="small-400">
          <s-stack direction="block" gap="small-500">
            {CHANNEL_OPTIONS.map((option) => (
              <s-clickable
                key={option.value}
                commandFor={CHANNEL_POPOVER_ID}
                command="--hide"
                onClick={() => onChange(option.value)}
                paddingInline="small-200"
                paddingBlock="small-400"
                borderRadius="base"
              >
                <span className="popover-option">
                  <span
                    className={`popover-option-check${
                      option.value === channel
                        ? " popover-option-check-selected"
                        : ""
                    }`}
                  >
                    <s-icon
                      type="check"
                      color={option.value === channel ? undefined : "subdued"}
                    />
                  </span>
                  <span
                    className={
                      option.value === channel
                        ? "popover-option-label-selected"
                        : undefined
                    }
                  >
                    {option.label}
                  </span>
                </span>
              </s-clickable>
            ))}
          </s-stack>
        </s-box>
      </s-popover>
    </>
  );
}
