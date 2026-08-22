import { Fragment, useState } from "react";

import {
  PERIOD_PRESET_GROUPS,
  formatDay,
  presetLabel,
  rangeForPreset,
  shiftDay,
  type DayRange,
} from "../../lib/analytics-periods";

// Shopify-admin-style date range picker: quick-pick sidebar on the left,
// Starting/Ending fields + two month calendars on the right, Cancel/Apply
// footer. Selection is staged locally; Apply hands the preset + range to the
// parent (which navigates), Cancel/reopen revert to the applied values.
//
// `today` is the SHOP-ZONE current day, resolved by the loader — this
// component must never derive it from the browser clock, or "Today" would
// mean the viewer's timezone instead of the store's books.

const POPOVER_ID = "analytics-period-popover";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Inlined rather than living in analytics.css: route-imported CSS files can
 *  fail to apply in the embedded-admin dev session, and these pickers render
 *  on more pages than Analytics. Both pickers ship the block; the duplicate
 *  style tag is harmless. */
export const ANALYTICS_POPOVER_STYLES = `
.analytics-quick-pick {
  display: block;
  inline-size: 100%;
  text-align: left;
  padding: 6px 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  font-family: inherit;
  font-size: 13px;
  color: inherit;
  cursor: pointer;
}
.analytics-quick-pick[data-selected] {
  background: rgba(0, 0, 0, 0.08);
  font-weight: 600;
}
.analytics-period-popover {
  display: flex;
}
.analytics-period-sidebar {
  inline-size: 170px;
  flex-shrink: 0;
  padding: 8px;
  border-inline-end: 1px solid #e1e3e5;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.analytics-period-main {
  display: flex;
  flex-direction: column;
}
.analytics-period-fields {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 12px;
}
.analytics-period-calendars {
  display: flex;
  gap: 12px;
  padding: 0 12px 12px;
}
.analytics-period-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px;
}
.analytics-comparison-popover {
  inline-size: 260px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
@media (max-width: 490px) {
  .analytics-period-calendars > :nth-child(2) {
    display: none;
  }
  .analytics-period-sidebar {
    inline-size: 130px;
  }
}
`;

const monthOf = (day: string) => day.slice(0, 7);

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const total = y * 12 + (m - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

// Left calendar month for a range: the range's start month, except when the
// whole range sits in the current month — then current month goes on the
// right calendar (matching the admin picker).
export function leftViewFor(range: DayRange, today: string): string {
  const startMonth = monthOf(range.start);
  if (monthOf(range.end) === startMonth && startMonth === monthOf(today)) {
    return addMonths(startMonth, -1);
  }
  return startMonth;
}

export function QuickPick({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="analytics-quick-pick"
      data-selected={selected ? "true" : undefined}
    >
      {children}
    </button>
  );
}

export function PeriodPicker({
  preset,
  range,
  today,
  onApply,
}: {
  preset: string;
  range: DayRange;
  today: string;
  onApply: (preset: string, range: DayRange) => void;
}) {
  const [draftPreset, setDraftPreset] = useState(preset);
  const [start, setStart] = useState(range.start);
  const [end, setEnd] = useState(range.end); // "" while an end pick is pending
  const [startText, setStartText] = useState(range.start);
  const [endText, setEndText] = useState(range.end);
  const [view, setView] = useState(() => leftViewFor(range, today));

  const setDraft = (nextPreset: string, nextStart: string, nextEnd: string) => {
    setDraftPreset(nextPreset);
    setStart(nextStart);
    setEnd(nextEnd);
    setStartText(nextStart);
    setEndText(nextEnd);
    if (nextStart) {
      setView(
        leftViewFor({ start: nextStart, end: nextEnd || nextStart }, today),
      );
    }
  };

  const resetToApplied = () => setDraft(preset, range.start, range.end);

  const pickPreset = (value: string) => {
    const picked = rangeForPreset(value, today);
    if (picked) setDraft(value, picked.start, picked.end);
  };

  // Both calendars report here; a first click arrives as "YYYY-MM-DD--".
  // The date pickers also ECHO an event when a quick-pick sets their value
  // programmatically; treating that echo as a merchant click flipped every
  // preset straight to "Custom range". Only a value that differs from the
  // staged range is a real calendar interaction.
  const handleCalendarValue = (value: string) => {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})--(\d{4}-\d{2}-\d{2})?$/);
    if (!match) return;
    const nextStart = match[1];
    const nextEnd = match[2] ?? "";
    if (nextStart === start && nextEnd === end) return;
    setDraftPreset("custom");
    setStart(nextStart);
    setStartText(nextStart);
    setEnd(nextEnd);
    setEndText(nextEnd);
  };

  const commitField = (which: "start" | "end", raw: string) => {
    const value = raw.trim();
    if (!DAY_RE.test(value) || value > today) {
      setStartText(start);
      setEndText(end);
      return;
    }
    let nextStart = which === "start" ? value : start;
    let nextEnd = which === "end" ? value : end;
    if (nextStart && nextEnd && nextStart > nextEnd) {
      [nextStart, nextEnd] = [nextEnd, nextStart];
    }
    setDraft("custom", nextStart, nextEnd);
  };

  // The popover is closed declaratively by command="--hide" on the footer
  // buttons (the documented way); these handlers only stage the result.
  const apply = () => {
    if (!start || !end) return;
    onApply(draftPreset, { start, end });
  };

  const cancel = () => resetToApplied();

  const calendarValue = end ? `${start}--${end}` : start ? `${start}--` : "";
  const disallowFuture = `${shiftDay(today, 1)}--`;
  const triggerLabel =
    presetLabel(preset) ??
    `${formatDay(range.start)} – ${formatDay(range.end)}`;

  return (
    <>
      <style>{ANALYTICS_POPOVER_STYLES}</style>
      <s-button icon="calendar" commandFor={POPOVER_ID} command="--toggle">
        <s-stack direction="inline" gap="small-500" alignItems="center">
          {/* Wrapped label text misses the button's own label styling, so it
              restates the admin's button weight AND size (550 / 13px) — the
              SelectPopoverFilter trigger pattern, plus the size the wrapper
              also loses. Small chevron, tight to the label, like the native
              picker pills. */}
          <span style={{ fontWeight: 550, fontSize: "0.8125rem" }}>
            {triggerLabel}
          </span>
          <s-icon type="chevron-down" size="small" />
        </s-stack>
      </s-button>
      <s-popover id={POPOVER_ID} onShow={resetToApplied}>
        <div className="analytics-period-popover">
          <div className="analytics-period-sidebar">
            {PERIOD_PRESET_GROUPS.map((group, index) => (
              <Fragment key={group[0].value}>
                {index > 0 && <s-divider />}
                {group.map((def) => (
                  <QuickPick
                    key={def.value}
                    selected={draftPreset === def.value}
                    onClick={() => pickPreset(def.value)}
                  >
                    {def.label}
                  </QuickPick>
                ))}
              </Fragment>
            ))}
            <s-divider />
            <QuickPick
              selected={draftPreset === "custom"}
              onClick={() => setDraftPreset("custom")}
            >
              Custom range
            </QuickPick>
          </div>

          <div className="analytics-period-main">
            <div className="analytics-period-fields">
              <s-text-field
                label="Starting"
                labelAccessibilityVisibility="exclusive"
                placeholder="YYYY-MM-DD"
                value={startText}
                onInput={(event) => setStartText(event.currentTarget.value)}
                onChange={(event) =>
                  commitField("start", event.currentTarget.value)
                }
              />
              <s-icon type="arrow-right" color="subdued" />
              <s-text-field
                label="Ending"
                labelAccessibilityVisibility="exclusive"
                placeholder="YYYY-MM-DD"
                value={endText}
                onInput={(event) => setEndText(event.currentTarget.value)}
                onChange={(event) =>
                  commitField("end", event.currentTarget.value)
                }
              />
            </div>
            <div className="analytics-period-calendars">
              <s-date-picker
                type="range"
                value={calendarValue}
                view={view}
                disallow={disallowFuture}
                onInput={(event) =>
                  handleCalendarValue(event.currentTarget.value)
                }
                onChange={(event) =>
                  handleCalendarValue(event.currentTarget.value)
                }
                onViewChange={(event) => {
                  const next = event.currentTarget.view;
                  if (next !== view) setView(next);
                }}
              />
              <s-date-picker
                type="range"
                value={calendarValue}
                view={addMonths(view, 1)}
                disallow={disallowFuture}
                onInput={(event) =>
                  handleCalendarValue(event.currentTarget.value)
                }
                onChange={(event) =>
                  handleCalendarValue(event.currentTarget.value)
                }
                onViewChange={(event) => {
                  const next = addMonths(event.currentTarget.view, -1);
                  if (next !== view) setView(next);
                }}
              />
            </div>
            <s-divider />
            <div className="analytics-period-footer">
              <s-button
                commandFor={POPOVER_ID}
                command="--hide"
                onClick={cancel}
              >
                Cancel
              </s-button>
              <s-button
                variant="primary"
                disabled={!start || !end}
                commandFor={POPOVER_ID}
                command="--hide"
                onClick={apply}
              >
                Apply
              </s-button>
            </div>
          </div>
        </div>
      </s-popover>
    </>
  );
}
