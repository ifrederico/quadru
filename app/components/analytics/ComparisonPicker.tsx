import { useRef, useState, type ElementRef } from "react";

import {
  COMPARISON_OPTIONS,
  formatDay,
  shiftDay,
  type ComparisonChoice,
  type ComparisonMode,
  type DayRange,
} from "../../lib/analytics-periods";
import {
  ANALYTICS_POPOVER_STYLES,
  QuickPick,
  addMonths,
  leftViewFor,
} from "./PeriodPicker";

// Native-analytics-style comparison control: a calendar-compare button
// labeled with the resolved compare window, opening an option list. Picking
// a derived mode applies immediately (the parent navigates). "Custom range"
// expands the popover into the period picker's calendar panel; the pick is
// staged locally and Apply hands the window to the parent.
//
// A custom window's LENGTH is not a free choice: the chart pairs the two
// windows point-for-point, so the comparison must span exactly as many days
// as the current period. The merchant anchors either end (a calendar click
// or the Starting field moves the start; the Ending field moves the end) and
// the other end follows at the locked distance.

const POPOVER_ID = "analytics-comparison-popover";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function ComparisonPicker({
  compare,
  window,
  today,
  rangeDays,
  onSelect,
  onApplyCustom,
}: {
  compare: ComparisonChoice;
  /** The APPLIED comparison window, resolved by the loader — derived modes
   *  and custom windows alike, so the trigger label needs no mode math. */
  window: DayRange;
  /** Shop-zone current day, for the calendars' future-day cutoff. */
  today: string;
  /** Days in the current period; every custom window spans exactly this. */
  rangeDays: number;
  onSelect: (mode: ComparisonMode) => void;
  onApplyCustom: (window: DayRange) => void;
}) {
  const popover = useRef<ElementRef<"s-popover">>(null);

  const [draftChoice, setDraftChoice] = useState<ComparisonChoice>(compare);
  const [start, setStart] = useState(window.start);
  const [end, setEnd] = useState(window.end); // "" while an end pick is pending
  const [startText, setStartText] = useState(window.start);
  const [endText, setEndText] = useState(window.end);
  const [view, setView] = useState(() => leftViewFor(window, today));

  const setDraft = (nextStart: string, nextEnd: string) => {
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

  const resetToApplied = () => {
    setDraftChoice(compare);
    setDraft(window.start, window.end);
  };

  // s-popover has no public close method (hideOverlay lives on the modal
  // class), so close via its "--hide" command — the same mechanism
  // commandFor buttons use — with a method call if a future version adds one.
  const closePopover = () => {
    const el = popover.current as
      (HTMLElement & { hideOverlay?: () => void }) | null;
    if (!el) return;
    if (typeof el.hideOverlay === "function") el.hideOverlay();
    else
      el.dispatchEvent(
        Object.assign(new Event("command"), { command: "--hide" }),
      );
  };

  // The latest start whose locked-span window still ends by today. Every
  // anchor clamps to it: a window running past today would pair the period
  // against empty future days and chart a fake −100%.
  const latestStart = shiftDay(today, -(rangeDays - 1));
  const windowFromStart = (value: string): DayRange => {
    const nextStart = value <= latestStart ? value : latestStart;
    return { start: nextStart, end: shiftDay(nextStart, rangeDays - 1) };
  };

  // Both calendars report here; the clicked day anchors the window's start
  // and the end follows at the locked span. Ignore the echo fired when our
  // own state update re-sets the calendar value prop (see PeriodPicker's
  // handler for the full story).
  const handleCalendarValue = (value: string) => {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})--(\d{4}-\d{2}-\d{2})?$/);
    if (!match) return;
    const next = windowFromStart(match[1]);
    if (next.start === start && next.end === end) return;
    setDraft(next.start, next.end);
  };

  // Typing a date anchors that end of the window; the other end follows at
  // the locked span. Either anchor rejects a future day — the calendars
  // already disallow them, and the two paths must agree.
  const commitField = (which: "start" | "end", raw: string) => {
    const value = raw.trim();
    if (!DAY_RE.test(value) || value > today) {
      setStartText(start);
      setEndText(end);
      return;
    }
    if (which === "start") {
      const next = windowFromStart(value);
      setDraft(next.start, next.end);
    } else {
      setDraft(shiftDay(value, -(rangeDays - 1)), value);
    }
  };

  const applyCustom = () => {
    if (!start || !end) return;
    onApplyCustom({ start, end });
  };

  const custom = draftChoice === "custom";
  const calendarValue = end ? `${start}--${end}` : start ? `${start}--` : "";
  const disallowFuture = `${shiftDay(today, 1)}--`;

  // A single-day window names itself when it can ("Yesterday" beats
  // "Jul 31, 2026 – Jul 31, 2026"), and never repeats its one date.
  const triggerLabel =
    window.start === window.end
      ? window.start === shiftDay(today, -1)
        ? "Yesterday"
        : window.start === today
          ? "Today"
          : formatDay(window.start)
      : `${formatDay(window.start)} – ${formatDay(window.end)}`;

  const quickPicks = (
    <>
      {COMPARISON_OPTIONS.map((option) => (
        <QuickPick
          key={option.value}
          selected={compare === option.value && draftChoice === option.value}
          onClick={() => {
            setDraftChoice(option.value);
            onSelect(option.value);
            closePopover();
          }}
        >
          {option.label}
        </QuickPick>
      ))}
      <s-divider />
      <QuickPick
        selected={draftChoice === "custom"}
        onClick={() => setDraftChoice("custom")}
      >
        Custom range
      </QuickPick>
    </>
  );

  return (
    <>
      <style>{ANALYTICS_POPOVER_STYLES}</style>
      <s-button
        icon="calendar-compare"
        commandFor={POPOVER_ID}
        command="--toggle"
      >
        <s-stack direction="inline" gap="small-500" alignItems="center">
          <span style={{ fontWeight: 550, fontSize: "0.8125rem" }}>
            {triggerLabel}
          </span>
          <s-icon type="chevron-down" size="small" />
        </s-stack>
      </s-button>
      <s-popover id={POPOVER_ID} ref={popover} onShow={resetToApplied}>
        {custom ? (
          <div className="analytics-period-popover">
            <div className="analytics-period-sidebar">{quickPicks}</div>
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
              <s-text color="subdued">
                The comparison covers {rangeDays}{" "}
                {rangeDays === 1 ? "day" : "days"} to match the selected period.
              </s-text>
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
                  onClick={resetToApplied}
                >
                  Cancel
                </s-button>
                <s-button
                  variant="primary"
                  disabled={!start || !end}
                  commandFor={POPOVER_ID}
                  command="--hide"
                  onClick={applyCustom}
                >
                  Apply
                </s-button>
              </div>
            </div>
          </div>
        ) : (
          <div className="analytics-comparison-popover">{quickPicks}</div>
        )}
      </s-popover>
    </>
  );
}
