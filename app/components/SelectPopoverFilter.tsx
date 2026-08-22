import { useState } from "react";

export interface SelectPopoverOption {
  value: string;
  label: string;
}

export function PopoverOption({
  popoverId,
  option,
  selected,
  onChange,
}: {
  popoverId: string;
  option: SelectPopoverOption;
  selected: boolean;
  onChange: (value: string) => void;
}) {
  const [highlighted, setHighlighted] = useState(false);
  const showCheck = selected || highlighted;

  return (
    <div
      onMouseEnter={() => setHighlighted(true)}
      onMouseLeave={() => setHighlighted(false)}
    >
      <s-clickable
        commandFor={popoverId}
        command="--hide"
        onClick={() => onChange(option.value)}
        onFocus={() => setHighlighted(true)}
        onBlur={() => setHighlighted(false)}
        paddingInline="small-200"
        paddingBlock="small-400"
        borderRadius="base"
      >
        <s-grid
          gridTemplateColumns="20px minmax(0, 1fr)"
          gap="small-200"
          alignItems="center"
        >
          <s-box inlineSize="20px">
            {showCheck ? (
              <s-icon
                type="check"
                color={selected ? undefined : "subdued"}
              />
            ) : null}
          </s-box>
          <span style={{ fontWeight: selected ? 600 : 400 }}>{option.label}</span>
        </s-grid>
      </s-clickable>
    </div>
  );
}

export function SelectPopoverFilter({
  popoverId,
  accessibilityLabel,
  value,
  options,
  onChange,
  triggerVariant = "text",
}: {
  popoverId: string;
  accessibilityLabel: string;
  value: string;
  options: SelectPopoverOption[];
  onChange: (value: string) => void;
  // "text" is the quiet filter look; "button" is the admin's disclosure
  // button (bordered, label + down chevron), for pickers that should read
  // as a control rather than a filter.
  triggerVariant?: "text" | "button";
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuReady, setMenuReady] = useState(false);
  const activeLabel =
    options.find((option) => option.value === value)?.label ?? options[0]?.label;

  return (
    <>
      {triggerVariant === "button" ? (
        <s-button
          commandFor={popoverId}
          accessibilityLabel={accessibilityLabel}
        >
          <s-stack direction="inline" gap="small-500" alignItems="center">
            {/* The stack keeps label + chevron centered as one unit, but
                text inside any wrapper misses the button's own label
                styling and falls back to body weight — so the label
                restates the admin's button weight (550; 500 and 600 both
                visibly mismatch a plain-text s-button like "Manage"). */}
            <span style={{ fontWeight: 550 }}>{activeLabel}</span>
            <s-icon type="chevron-down" />
          </s-stack>
        </s-button>
      ) : (
        <s-clickable
          commandFor={popoverId}
          accessibilityLabel={accessibilityLabel}
          inlineSize="auto"
          paddingInline="small-200"
          paddingBlock="small-400"
          borderRadius="base"
          background={menuOpen ? "strong" : undefined}
        >
          <s-stack direction="inline" gap="small-400" alignItems="center">
            <s-text type="strong">{activeLabel}</s-text>
            <s-icon type="select" />
          </s-stack>
        </s-clickable>
      )}

      <s-popover
        id={popoverId}
        onShow={() => setMenuOpen(true)}
        onHide={() => setMenuOpen(false)}
        onAfterShow={() => setMenuReady(true)}
        onAfterHide={() => setMenuReady(false)}
      >
        <s-box padding="small-400">
          <div style={{ opacity: menuReady ? 1 : 0 }}>
            <s-stack direction="block" gap="small-500">
              {options.map((option) => {
                const selected = option.value === value;
                return (
                  <PopoverOption
                    key={option.value || "all"}
                    popoverId={popoverId}
                    option={option}
                    selected={selected}
                    onChange={onChange}
                  />
                );
              })}
            </s-stack>
          </div>
        </s-box>
      </s-popover>
    </>
  );
}
