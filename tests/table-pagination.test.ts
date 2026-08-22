import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PolarisPaginatedTable } from "../app/components/PolarisPaginatedTable";
import {
  attachPolarisTablePaginationListeners,
  polarisTablePaginationProps,
} from "../app/lib/table-pagination";

function renderTable(hasPreviousPage: boolean, hasNextPage: boolean): string {
  return renderToStaticMarkup(
    React.createElement(
      "s-table",
      polarisTablePaginationProps(hasPreviousPage, hasNextPage),
    ),
  );
}

describe("polarisTablePaginationProps", () => {
  it("omits false pagination attributes from the server HTML", () => {
    expect(renderTable(false, false)).toBe("<s-table></s-table>");
  });

  it("renders only the pagination attributes that are enabled", () => {
    expect(renderTable(false, true)).toBe(
      '<s-table paginate="true" hasNextPage="true"></s-table>',
    );
    expect(renderTable(true, false)).toBe(
      '<s-table paginate="true" hasPreviousPage="true"></s-table>',
    );
    expect(renderTable(true, true)).toBe(
      '<s-table paginate="true" hasPreviousPage="true" hasNextPage="true"></s-table>',
    );
  });
});

describe("attachPolarisTablePaginationListeners", () => {
  it("bridges Polaris custom events and removes both listeners", () => {
    const table = new EventTarget();
    let previousCalls = 0;
    let nextCalls = 0;

    const detach = attachPolarisTablePaginationListeners(
      table,
      () => {
        previousCalls += 1;
      },
      () => {
        nextCalls += 1;
      },
    );

    table.dispatchEvent(new Event("previouspage"));
    table.dispatchEvent(new Event("nextpage"));
    expect({ previousCalls, nextCalls }).toEqual({
      previousCalls: 1,
      nextCalls: 1,
    });

    detach();
    table.dispatchEvent(new Event("previouspage"));
    table.dispatchEvent(new Event("nextpage"));
    expect({ previousCalls, nextCalls }).toEqual({
      previousCalls: 1,
      nextCalls: 1,
    });
  });
});

describe("PolarisPaginatedTable", () => {
  it("keeps custom event callbacks out of server-rendered attributes", () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        PolarisPaginatedTable,
        {
          hasPreviousPage: false,
          hasNextPage: true,
          onPreviousPage: () => {},
          onNextPage: () => {},
        },
        React.createElement("s-table-body"),
      ),
    );

    expect(markup).toContain('paginate="true"');
    expect(markup).toContain('hasNextPage="true"');
    expect(markup).not.toMatch(/on(previous|next)page/i);
  });
});
