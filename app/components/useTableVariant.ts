import { useEffect, useState } from "react";

/** s-table's auto variant measures itself during load, while custom
 *  elements are still upgrading, and near the width threshold the outcome
 *  is a coin flip — the same page settles as a table on one load and as
 *  the stacked list on the next. Pin the variant to the 490px boundary the
 *  table CSS already keys on, so the choice is deterministic. */
export function useTableVariant(): "table" | "list" {
  // SSR renders desktop-first; a phone corrects itself at hydration.
  const [desktop, setDesktop] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 490px)");
    const update = () => setDesktop(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return desktop ? "table" : "list";
}
