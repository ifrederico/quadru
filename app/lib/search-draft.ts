export const SEARCH_DEBOUNCE_MS = 500;

export function shouldReplaceSearchDraft(
  urlValue: string,
  lastSubmittedValue: string,
): boolean {
  return urlValue !== lastSubmittedValue;
}
