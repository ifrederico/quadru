import { useEffect, useRef, useState } from "react";

import {
  SEARCH_DEBOUNCE_MS,
  shouldReplaceSearchDraft,
} from "../lib/search-draft";

// Keep typing local. Update the URL after the user stops for 500 ms.
export function DebouncedSearchField({
  label,
  placeholder,
  initialValue,
  onCommit,
  slot,
}: {
  label: string;
  placeholder: string;
  initialValue: string;
  onCommit: (value: string) => void;
  slot?: "filters";
}) {
  const [value, setValue] = useState(initialValue);
  const onCommitRef = useRef(onCommit);
  const lastSubmittedValueRef = useRef(initialValue);
  onCommitRef.current = onCommit;

  // Accept external URL changes, such as a browser Back action.
  // Ignore this field's response because the user can type during the request.
  useEffect(() => {
    if (
      !shouldReplaceSearchDraft(
        initialValue,
        lastSubmittedValueRef.current,
      )
    ) {
      return;
    }
    lastSubmittedValueRef.current = initialValue;
    setValue(initialValue);
  }, [initialValue]);

  useEffect(() => {
    if (value === initialValue) return;
    const id = setTimeout(() => {
      lastSubmittedValueRef.current = value;
      onCommitRef.current(value);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [value, initialValue]);

  return (
    <s-search-field
      slot={slot}
      label={label}
      labelAccessibilityVisibility="exclusive"
      placeholder={placeholder}
      value={value}
      onInput={(event) => setValue(event.currentTarget.value)}
    />
  );
}
