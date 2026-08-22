import { useState } from "react";

export interface ChipPickerOption {
  value: string;
  label: string;
}

const PICKER_CLASS = "chip-picker";

// Companion to SelectPopoverField: a label row with a plus button that opens
// a multi-select popover, and a bordered field underneath holding the chosen
// options as removable chips — the admin's Collections-field pattern. Native
// buttons for the same reason as SelectPopoverField (s-clickable's hover
// wash), sharing its hairline-ring and selected-grey tokens.
const PICKER_STYLES = `
button.${PICKER_CLASS}-add {
  appearance: none;
  border: none;
  margin: 0;
  padding: var(--p-space-050, 0.125rem);
  background: transparent;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  border-radius: var(--p-border-radius-full, 62.5rem);
}
button.${PICKER_CLASS}-add:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
button.${PICKER_CLASS}-empty-add {
  appearance: none;
  border: none;
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: var(--p-space-100, 0.25rem);
  font: inherit;
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  background: var(--p-color-bg-surface-secondary, rgba(0, 0, 0, 0.06));
  border-radius: var(--p-border-radius-200, 0.5rem);
  padding: var(--p-space-050, 0.125rem) var(--p-space-200, 0.5rem);
  cursor: pointer;
}
button.${PICKER_CLASS}-empty-add:hover {
  background: var(--p-color-bg-surface-hover, rgba(0, 0, 0, 0.08));
}
button.${PICKER_CLASS}-empty-add:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
.${PICKER_CLASS}-box {
  border-radius: var(--p-border-radius-200, 0.5rem);
  box-shadow: 0 0 0 var(--p-border-width-0165, 0.04125rem) var(--p-color-input-border, rgba(138, 138, 138, 1));
  background: var(--p-color-input-bg-surface, rgba(253, 253, 253, 1));
  padding: var(--p-space-150, 0.375rem) var(--p-space-200, 0.5rem);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--p-space-100, 0.25rem);
}
/* Custom chip: s-chip's remove button is always visible inside its shadow
   DOM; here the ✕ sits beside the label and is only revealed on hover. */
.${PICKER_CLASS}-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  max-inline-size: 100%;
  overflow: hidden;
  background: var(--p-color-bg-fill-tertiary, rgba(227, 227, 227, 1));
  border-radius: var(--p-border-radius-200, 0.5rem);
  padding: var(--p-space-050, 0.125rem) var(--p-space-200, 0.5rem);
}
.${PICKER_CLASS}-chip .chip-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.${PICKER_CLASS}-chip .chip-remove {
  position: absolute;
  inset-block: 0;
  inset-inline-end: 0;
  display: inline-flex;
  align-items: center;
  border: none;
  margin: 0;
  padding-inline: var(--p-space-050, 0.125rem);
  background: var(--p-color-bg-fill-tertiary, rgba(227, 227, 227, 1));
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
}
.${PICKER_CLASS}-chip:hover .chip-remove,
.${PICKER_CLASS}-chip .chip-remove:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
.${PICKER_CLASS}-chip .chip-remove .chip-remove-icon {
  display: inline-flex;
  align-items: center;
  padding: var(--p-space-025, 0.0625rem);
  border-radius: var(--p-border-radius-100, 0.25rem);
}
.${PICKER_CLASS}-chip .chip-remove:hover .chip-remove-icon {
  background: var(--p-color-bg-surface-hover, rgba(212, 212, 212, 1));
}
.${PICKER_CLASS}-chip .chip-remove:active .chip-remove-icon {
  background: rgba(204, 204, 204, 1);
}
.${PICKER_CLASS}-chip .chip-remove:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: -0.0625rem;
  border-radius: var(--p-border-radius-200, 0.5rem);
}
button.${PICKER_CLASS}-row {
  appearance: none;
  border: none;
  inline-size: 100%;
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  align-items: center;
  gap: var(--p-space-200, 0.5rem);
  font: inherit;
  color: inherit;
  text-align: start;
  background: transparent;
  border-radius: var(--p-border-radius-200, 0.5rem);
  padding: var(--p-space-150, 0.375rem) var(--p-space-200, 0.5rem);
  cursor: pointer;
}
button.${PICKER_CLASS}-row:hover,
button.${PICKER_CLASS}-row.selected {
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
}
button.${PICKER_CLASS}-row:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
`;

export function ChipPickerField({
  popoverId,
  label,
  addAccessibilityLabel,
  values,
  options,
  onChange,
  emptyAddLabel,
}: {
  popoverId: string;
  label: string;
  addAccessibilityLabel: string;
  values: string[];
  options: ChipPickerOption[];
  onChange: (values: string[]) => void;
  emptyAddLabel: string;
}) {
  const [menuReady, setMenuReady] = useState(false);
  const [addHovered, setAddHovered] = useState(false);
  const selected = options.filter((option) => values.includes(option.value));

  const toggle = (value: string) =>
    onChange(
      values.includes(value)
        ? values.filter((current) => current !== value)
        : [...values, value],
    );

  return (
    <>
      <style>{PICKER_STYLES}</style>
      <div role="group" aria-label={label}>
        <s-stack direction="block" gap="small-400">
          <s-grid
            gridTemplateColumns="minmax(0, 1fr) auto"
            gap="small-200"
            alignItems="center"
          >
            <s-text>{label}</s-text>
            {/* visibility (not conditional render) so the label row keeps
                its height when the add affordance moves into the box below. */}
            <button
              type="button"
              className={`${PICKER_CLASS}-add`}
              aria-label={addAccessibilityLabel}
              style={
                selected.length === 0 ? { visibility: "hidden" } : undefined
              }
              tabIndex={selected.length === 0 ? -1 : undefined}
              onMouseEnter={() => setAddHovered(true)}
              onMouseLeave={() => setAddHovered(false)}
              {...{ commandfor: popoverId, command: "--toggle" }}
            >
              <s-icon
                type="plus-circle"
                color={addHovered ? undefined : "subdued"}
              />
            </button>
          </s-grid>

          {selected.length === 0 ? (
            <div className={`${PICKER_CLASS}-box`}>
              <button
                type="button"
                className={`${PICKER_CLASS}-empty-add`}
                {...{ commandfor: popoverId, command: "--toggle" }}
              >
                <s-icon type="plus-circle" size="small" />
                <span>{emptyAddLabel}</span>
              </button>
            </div>
          ) : (
            <div className={`${PICKER_CLASS}-box`}>
              {selected.map((option) => (
                <span key={option.value} className={`${PICKER_CLASS}-chip`}>
                  <span className="chip-label">{option.label}</span>
                  <button
                    type="button"
                    className="chip-remove"
                    aria-label={`Remove ${option.label}`}
                    onClick={() => toggle(option.value)}
                  >
                    <span className="chip-remove-icon">
                      <s-icon type="x" size="small" />
                    </span>
                  </button>
                </span>
              ))}
            </div>
          )}
        </s-stack>
      </div>

      <s-popover
        id={popoverId}
        onAfterShow={() => setMenuReady(true)}
        onAfterHide={() => setMenuReady(false)}
      >
        <s-box padding="small-400" minInlineSize="240px">
          <div style={{ opacity: menuReady ? 1 : 0 }}>
            <s-stack direction="block" gap="small-500">
              {options.map((option) => {
                const isSelected = values.includes(option.value);
                return (
                  <button
                    type="button"
                    key={option.value}
                    className={`${PICKER_CLASS}-row${isSelected ? " selected" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => toggle(option.value)}
                  >
                    <s-box inlineSize="20px">
                      {isSelected ? <s-icon type="check" /> : null}
                    </s-box>
                    {isSelected ? (
                      <s-text type="strong">{option.label}</s-text>
                    ) : (
                      <s-text>{option.label}</s-text>
                    )}
                  </button>
                );
              })}
            </s-stack>
          </div>
        </s-box>
      </s-popover>
    </>
  );
}
