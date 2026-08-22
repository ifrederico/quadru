import { useEffect } from "react";

// The admin-style full-row hover wash for s-table.
//
// The wash cannot come from light-DOM CSS alone: the s-table-row and
// s-table-cell hosts are display: contents, and the real cell boxes live in
// each cell's shadow root (the .table-cell element polaris.js renders). The
// one thing that crosses that boundary is an inherited custom property, so
// the shared table styles set --quadru-row-wash on s-table-row:hover, and
// this component adopts one small stylesheet into every cell's shadow root
// to read it. The cell boxes tile the row at full height, so painting each
// of them washes the whole row seamlessly.
//
// Fragility is accepted the same way the disclosure fill's padding
// constants accept it: if Polaris renames .table-cell or seals its shadow
// roots, the wash silently stops and nothing breaks.
const WASH_RULE = `.table-cell { background: var(--quadru-row-wash, transparent); }`;

/** Mount once on a page whose s-table rows should wash on hover. Renders
 *  nothing. */
export function TableRowHoverWash() {
  useEffect(() => {
    let sheet: CSSStyleSheet;
    try {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(WASH_RULE);
    } catch {
      // No constructable-stylesheet support; the wash is an enhancement.
      return;
    }
    const roots = new Set<ShadowRoot>();
    const apply = () => {
      document.querySelectorAll("s-table-cell").forEach((cell) => {
        const root = cell.shadowRoot;
        if (root && !roots.has(root)) {
          roots.add(root);
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        }
      });
    };
    apply();
    // Cells upgrade asynchronously and mount with pagination, expansion,
    // and revalidation; catch both without polling.
    customElements.whenDefined("s-table-cell").then(apply, () => {});
    const observer = new MutationObserver(apply);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      roots.forEach((root) => {
        root.adoptedStyleSheets = root.adoptedStyleSheets.filter(
          (adopted) => adopted !== sheet,
        );
      });
    };
  }, []);
  return null;
}
