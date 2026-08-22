import {
  useEffect,
  useRef,
  type ComponentRef,
  type ReactNode,
} from "react";

import {
  attachPolarisTablePaginationListeners,
  polarisTablePaginationProps,
} from "../lib/table-pagination";

interface PolarisPaginatedTableProps {
  id?: string;
  variant?: "auto" | "list" | "table";
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  onPreviousPage: () => void;
  onNextPage: () => void;
  children?: ReactNode;
}

/**
 * Hydration-safe React 18 adapter for Polaris's paginated table.
 *
 * Event callbacks stay on this React component instead of becoming custom
 * element JSX props. The native Polaris events are connected in an effect,
 * after React has hydrated the server-rendered table.
 */
export function PolarisPaginatedTable({
  id,
  variant,
  hasPreviousPage,
  hasNextPage,
  onPreviousPage,
  onNextPage,
  children,
}: PolarisPaginatedTableProps) {
  // ComponentRef follows the Polaris React intrinsic declaration. A separate
  // Shopify package also augments HTMLElementTagNameMap with a different
  // `Table` type, so indexing that global map produces the wrong ref here.
  const tableRef = useRef<ComponentRef<"s-table">>(null);

  useEffect(() => {
    const table = tableRef.current;
    if (!table) return;

    return attachPolarisTablePaginationListeners(
      table,
      onPreviousPage,
      onNextPage,
    );
  }, [onPreviousPage, onNextPage]);

  return (
    <s-table
      ref={tableRef}
      id={id}
      // The component honors "table", although the published type currently
      // exposes only "auto" | "list".
      variant={variant as "auto" | "list" | undefined}
      {...polarisTablePaginationProps(hasPreviousPage, hasNextPage)}
    >
      {children}
    </s-table>
  );
}
