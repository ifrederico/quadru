import { useState } from "react";

export interface SelectPopoverFieldOption {
  value: string;
  label: string;
  description?: string;
}

const FIELD_CLASS = "select-popover-field";

// The admin styles its select-like fields with input-specific tokens
// (hairline border that darkens on hover) that have no component-prop
// equivalent, and s-clickable paints an unreachable shadow-DOM hover wash —
// so both the trigger and the option rows are native buttons styled here.
// They still drive the popover through the same invoker-commands attributes
// s-clickable would render.
//
const SELECTED_BG =
  "var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1))";

const FIELD_STYLES = `
button.${FIELD_CLASS},
button.${FIELD_CLASS}-option {
  appearance: none;
  border: none;
  margin: 0;
  inline-size: 100%;
  display: grid;
  align-items: center;
  gap: var(--p-space-200, 0.5rem);
  font: inherit;
  color: inherit;
  text-align: start;
  cursor: pointer;
  border-radius: var(--p-border-radius-200, 0.5rem);
}
button.${FIELD_CLASS}:focus-visible,
button.${FIELD_CLASS}-option:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
button.${FIELD_CLASS} {
  grid-template-columns: minmax(0, 1fr) auto;
  box-shadow: 0 0 0 var(--p-border-width-0165, 0.04125rem) var(--p-color-input-border, rgba(138, 138, 138, 1));
  background: var(--p-color-input-bg-surface, rgba(253, 253, 253, 1));
  padding: calc(var(--p-space-100, 0.25rem) + var(--p-space-050, 0.125rem)) var(--p-space-200, 0.5rem) calc(var(--p-space-100, 0.25rem) + var(--p-space-050, 0.125rem)) var(--p-space-250, 0.625rem);
}
button.${FIELD_CLASS}:hover {
  box-shadow: 0 0 0 var(--p-border-width-0165, 0.04125rem) var(--p-color-input-border-hover, rgba(97, 97, 97, 1));
  background: ${SELECTED_BG};
}
button.${FIELD_CLASS}:disabled {
  color: var(--p-color-text-disabled, rgba(138, 138, 138, 1));
  cursor: not-allowed;
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
}
button.${FIELD_CLASS}-option {
  grid-template-columns: 20px minmax(0, 1fr);
  align-items: start;
  background: transparent;
  padding: var(--p-space-150, 0.375rem) var(--p-space-200, 0.5rem);
}
button.${FIELD_CLASS}-option:hover,
button.${FIELD_CLASS}-option.selected {
  background: ${SELECTED_BG};
}
button.${FIELD_CLASS}-option .hover-check {
  visibility: hidden;
}
button.${FIELD_CLASS}-option:hover .hover-check,
button.${FIELD_CLASS}-option:focus-visible .hover-check {
  visibility: visible;
}
`;

function PopoverFieldOption({
  popoverId,
  option,
  selected,
  onChange,
}: {
  popoverId: string;
  option: SelectPopoverFieldOption;
  selected: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <button
      type="button"
      className={`${FIELD_CLASS}-option${selected ? " selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onChange(option.value)}
      {...{ commandfor: popoverId, command: "--hide" }}
    >
      <s-box inlineSize="20px">
        {selected ? (
          <s-icon type="check" />
        ) : (
          <span className="hover-check">
            <s-icon type="check" color="subdued" />
          </span>
        )}
      </s-box>
      <s-stack direction="block" gap="small-500">
        {selected ? (
          <s-text type="strong">{option.label}</s-text>
        ) : (
          <s-text>{option.label}</s-text>
        )}
        {option.description ? (
          <s-text color="subdued">{option.description}</s-text>
        ) : null}
      </s-stack>
    </button>
  );
}

// A select-look-alike whose menu is a popover with rich options (check mark,
// title, optional description) — the pattern the admin uses for the product
// page's Status field. SelectPopoverFilter is the compact pill cousin for
// index-table toolbars.
export function SelectPopoverField({
  popoverId,
  accessibilityLabel,
  value,
  options,
  onChange,
  disabled = false,
}: {
  popoverId: string;
  accessibilityLabel: string;
  value: string;
  options: SelectPopoverFieldOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuReady, setMenuReady] = useState(false);
  const [hovered, setHovered] = useState(false);
  const activeLabel =
    options.find((option) => option.value === value)?.label ??
    options[0]?.label;

  if (disabled) {
    return (
      <>
        <style>{FIELD_STYLES}</style>
        <button
          type="button"
          className={FIELD_CLASS}
          aria-label={accessibilityLabel}
          disabled
        >
          <s-text color="subdued">{activeLabel}</s-text>
          <s-icon type="select" color="subdued" />
        </button>
      </>
    );
  }

  return (
    <>
      <style>{FIELD_STYLES}</style>
      <button
        type="button"
        className={FIELD_CLASS}
        aria-label={accessibilityLabel}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        {...{ commandfor: popoverId, command: "--toggle" }}
      >
        <s-text>{activeLabel}</s-text>
        <s-icon
          type="select"
          color={hovered || menuOpen ? undefined : "subdued"}
        />
      </button>

      <s-popover
        id={popoverId}
        onShow={() => setMenuOpen(true)}
        onHide={() => setMenuOpen(false)}
        onAfterShow={() => setMenuReady(true)}
        onAfterHide={() => setMenuReady(false)}
      >
        <s-box padding="small-400" minInlineSize="280px">
          <div style={{ opacity: menuReady ? 1 : 0 }}>
            <s-stack direction="block" gap="small-500">
              {options.map((option) => (
                <PopoverFieldOption
                  key={option.value}
                  popoverId={popoverId}
                  option={option}
                  selected={option.value === value}
                  onChange={onChange}
                />
              ))}
            </s-stack>
          </div>
        </s-box>
      </s-popover>
    </>
  );
}
