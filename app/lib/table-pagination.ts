export interface PolarisTablePaginationProps {
  paginate?: true;
  hasPreviousPage?: true;
  hasNextPage?: true;
}

/**
 * Polaris table pagination flags are boolean properties on a custom element.
 * React 18 serializes an explicit false value as an HTML attribute containing
 * "false", which the element reads as enabled before hydration. Omitting false
 * properties keeps the server HTML and hydrated table in the same state.
 */
export function polarisTablePaginationProps(
  hasPreviousPage: boolean,
  hasNextPage: boolean,
): PolarisTablePaginationProps {
  return {
    ...(hasPreviousPage || hasNextPage ? { paginate: true as const } : {}),
    ...(hasPreviousPage ? { hasPreviousPage: true as const } : {}),
    ...(hasNextPage ? { hasNextPage: true as const } : {}),
  };
}

/**
 * React 18 does not reliably bridge custom-element events from JSX props
 * during SSR hydration. Polaris emits lowercase `previouspage`/`nextpage`
 * events, so attach them natively after hydration and clean them up whenever
 * the callbacks change.
 */
export function attachPolarisTablePaginationListeners(
  table: EventTarget,
  onPreviousPage: () => void,
  onNextPage: () => void,
): () => void {
  const previousPageListener = () => onPreviousPage();
  const nextPageListener = () => onNextPage();

  table.addEventListener("previouspage", previousPageListener);
  table.addEventListener("nextpage", nextPageListener);

  return () => {
    table.removeEventListener("previouspage", previousPageListener);
    table.removeEventListener("nextpage", nextPageListener);
  };
}
