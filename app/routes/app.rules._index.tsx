import { useEffect, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useNavigation,
  useRouteError,
  useSearchParams,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  clearComparisonContextCache,
  getComparisonContext,
} from "../.server/catalog-compare";
import {
  deletePlatformRules,
  listPlatformRules,
  setPlatformRulesEnabled,
} from "../.server/platform-rules";
import { DebouncedSearchField } from "../components/DebouncedSearchField";
import { FooterHelp } from "../components/FooterHelp";
import { PopoverOption } from "../components/SelectPopoverFilter";
import {
  describeCondition,
  ruleCoversProduct,
  type RulePlatform,
  type RuleProductCandidate,
} from "../lib/rules";
import { authenticate } from "../shopify.server";

const DATE_LABEL: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "long",
  day: "numeric",
  timeZone: "UTC",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const rules = await listPlatformRules(session.shop);

  // "Products impacted": how many catalog rows each rule's conditions match,
  // evaluated against the same candidates the comparison uses (every Shopify
  // product plus Square-only items). Best-effort: the counts column shows
  // an em-dash placeholder if the sweep is unavailable.
  let candidates: RuleProductCandidate[] | null = null;
  try {
    const context = await getComparisonContext(admin, session.shop);
    candidates = [
      ...[...context.summaries.values()].map((summary) => ({
        skus: summary.skus,
        title: summary.title,
        variants: summary.variants.map((variant) => ({
          sku: variant.sku,
          title: variant.title,
        })),
      })),
      ...context.onlySquare.map((item) => ({
        skus: item.skus,
        title: item.name,
        variants: item.variations.map((variation) => ({
          sku: variation.sku,
          title: variation.name,
        })),
      })),
    ];
  } catch (error) {
    console.error(
      `Rule impact counts unavailable for shop ${session.shop}`,
      error,
    );
  }

  return {
    rules: rules.map((rule) => ({
      id: rule.id,
      platform: rule.platform,
      enabled: rule.enabled,
      notes: rule.notes,
      description: rule.conditions.map(describeCondition).join(" and "),
      impacted: candidates
        ? candidates.filter((candidate) =>
            ruleCoversProduct(rule.conditions, candidate),
          ).length
        : null,
      createdAtIso: rule.createdAt.toISOString(),
      updatedAtIso: rule.updatedAt.toISOString(),
      createdLabel: rule.createdAt.toLocaleDateString("en-US", DATE_LABEL),
      updatedLabel: rule.updatedAt.toLocaleDateString("en-US", DATE_LABEL),
    })),
  };
};

function parseIds(raw: FormDataEntryValue | null): string[] | null {
  if (typeof raw !== "string") return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    if (
      !Array.isArray(decoded) ||
      decoded.length === 0 ||
      !decoded.every(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");
  const ids = parseIds(formData.get("ids"));
  if (!ids) {
    throw new Response("Missing rule ids", { status: 400 });
  }

  if (intent === "delete") {
    await deletePlatformRules(session.shop, ids);
    clearComparisonContextCache(session.shop);
    return { done: "deleted" as const, count: ids.length };
  }
  if (intent === "activate" || intent === "deactivate") {
    await setPlatformRulesEnabled(session.shop, ids, intent === "activate");
    clearComparisonContextCache(session.shop);
    return { done: intent, count: ids.length };
  }

  throw new Response("Unknown rules action", { status: 400 });
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

type RuleRow = ReturnType<typeof useLoaderData<typeof loader>>["rules"][number];

type RulesTab = "all" | "active" | "inactive";
type RulesSortField = "rule" | "created" | "updated";
type RulesSortDir = "asc" | "desc";

const TABS: Array<{ key: RulesTab; label: string }> = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "inactive", label: "Inactive" },
];

const SORT_FIELD_OPTIONS: Array<{ value: RulesSortField; label: string }> = [
  { value: "rule", label: "Rule" },
  { value: "created", label: "Created on" },
  { value: "updated", label: "Last updated" },
];

const EMPTY_TAB_COPY: Record<RulesTab, string> = {
  all: "Rules you create will appear here",
  active: "No active rules",
  inactive: "No inactive rules",
};

function compareRules(
  a: RuleRow,
  b: RuleRow,
  field: RulesSortField,
  dir: RulesSortDir,
): number {
  const flip = dir === "asc" ? 1 : -1;
  const primary =
    field === "rule"
      ? a.description.localeCompare(b.description)
      : field === "created"
        ? a.createdAtIso.localeCompare(b.createdAtIso)
        : a.updatedAtIso.localeCompare(b.updatedAtIso);
  return primary * flip || a.id.localeCompare(b.id);
}

/** Single-line cell text that truncates instead of wrapping or widening its
 *  column past the container (which flips s-table into list mode). */
function TruncatedText({
  maxWidth,
  children,
}: {
  maxWidth: number;
  children: React.ReactNode;
}) {
  return (
    <div
      style={{
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        maxWidth,
      }}
    >
      {children}
    </div>
  );
}

/** Tones mirror the Catalog's badges: Shopify blue, Square grey, green
 *  reserved for the synced state. */
function PlatformBadge({ platform }: { platform: RulePlatform }) {
  if (platform === "SHOPIFY") {
    return <s-badge tone="info">Shopify</s-badge>;
  }
  return <s-badge tone="neutral">Square</s-badge>;
}

export default function Rules() {
  const { rules } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const navigation = useNavigation();
  const [searchParams, setSearchParams] = useSearchParams();

  const [tab, setTab] = useState<RulesTab>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sortField, setSortField] = useState<RulesSortField>("created");
  const [sortDir, setSortDir] = useState<RulesSortDir>("desc");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const busy = fetcher.state !== "idle" || navigation.state === "loading";

  useEffect(() => {
    if (searchParams.get("deleted") !== "1") return;
    shopify.toast.show("Rule deleted");
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("deleted");
        return next;
      },
      { replace: true },
    );
  }, [searchParams, setSearchParams, shopify]);

  // Confirm bulk actions with a toast and drop the (now stale) selection.
  useEffect(() => {
    if (!fetcher.data || !("done" in fetcher.data)) return;
    const { done, count } = fetcher.data;
    const noun = count === 1 ? "rule" : "rules";
    shopify.toast.show(
      done === "deleted"
        ? `${count} ${noun} deleted`
        : done === "activate"
          ? `${count} ${noun} marked active`
          : `${count} ${noun} marked inactive`,
    );
    setSelectedIds(new Set());
  }, [fetcher.data, shopify]);

  // Tabs, search, and sort are client-side: a shop has at most a few dozen
  // rules, all already loaded.
  const visible = rules
    .filter((rule) =>
      tab === "all" ? true : tab === "active" ? rule.enabled : !rule.enabled,
    )
    .filter((rule) =>
      query
        ? `${rule.description} ${rule.notes ?? ""}`
            .toLowerCase()
            .includes(query.toLowerCase())
        : true,
    )
    .sort((a, b) => compareRules(a, b, sortField, sortDir));

  const visibleIds = visible.map((rule) => rule.id);
  const allSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  const toggleAll = (selected: boolean) =>
    setSelectedIds(selected ? new Set(visibleIds) : new Set());

  const toggleRow = (id: string, selected: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });

  const submitSelection = (intent: "delete" | "activate" | "deactivate") =>
    fetcher.submit(
      { intent, ids: JSON.stringify([...selectedIds]) },
      { method: "post" },
    );

  const renderToolbar = (slot?: "filters") => (
    <s-stack slot={slot} direction="block" gap="small-200">
      {/* Single row: tabs, then the search field filling the middle column
          when open (so it expands leftward from the search icon, like the
          admin's index tables), then the icon cluster. minBlockSize keeps
          the row from changing height as the field mounts. */}
      <s-grid
        gap="small-200"
        gridTemplateColumns="auto minmax(0, 1fr) auto"
        alignItems="center"
        minBlockSize="32px"
      >
        {/* max-content columns: s-clickable is full-width by default, which
            wraps a flex stack to one pill per line. */}
        <s-grid
          gridTemplateColumns={`repeat(${TABS.length}, max-content)`}
          gap="small-400"
          alignItems="center"
        >
          {TABS.map((entry) => {
            const active = tab === entry.key;
            return (
              <s-clickable
                key={entry.key}
                paddingInline="small-100"
                paddingBlock="small-300"
                borderRadius="base"
                background={active ? "subdued" : "transparent"}
                accessibilityLabel={`Show ${entry.label.toLowerCase()} rules`}
                onClick={() => setTab(entry.key)}
              >
                <s-text color={active ? undefined : "subdued"}>
                  <span style={{ fontWeight: 600 }}>{entry.label}</span>
                </s-text>
              </s-clickable>
            );
          })}
        </s-grid>

        {searchOpen ? (
          <DebouncedSearchField
            label="Search rules"
            placeholder="Search rules"
            initialValue={query}
            onCommit={setQuery}
          />
        ) : (
          <s-box />
        )}

        <s-stack direction="inline" gap="small-200" alignItems="center">
          {busy && <s-spinner accessibilityLabel="Loading rules" size="base" />}
          <s-button
            icon="search"
            variant="tertiary"
            accessibilityLabel={searchOpen ? "Close search" : "Search"}
            onClick={() => {
              if (searchOpen) setQuery("");
              setSearchOpen(!searchOpen);
            }}
          />
          <s-button
            icon="sort"
            variant="tertiary"
            accessibilityLabel="Sort"
            commandFor="rules-sort-popover"
          />
          <s-popover id="rules-sort-popover">
            <s-stack direction="block" gap="none">
              <s-box padding="small-400">
                <s-stack direction="block" gap="small-500">
                  {SORT_FIELD_OPTIONS.map((option) => (
                    <PopoverOption
                      key={option.value}
                      popoverId="rules-sort-popover"
                      option={option}
                      selected={sortField === option.value}
                      onChange={(value) =>
                        setSortField(value as RulesSortField)
                      }
                    />
                  ))}
                </s-stack>
              </s-box>
              <s-divider />
              <s-box padding="small-400">
                <s-stack direction="block" gap="small-500">
                  <PopoverOption
                    popoverId="rules-sort-popover"
                    option={{
                      value: "asc",
                      label: sortField === "rule" ? "A–Z" : "Oldest first",
                    }}
                    selected={sortDir === "asc"}
                    onChange={() => setSortDir("asc")}
                  />
                  <PopoverOption
                    popoverId="rules-sort-popover"
                    option={{
                      value: "desc",
                      label: sortField === "rule" ? "Z–A" : "Newest first",
                    }}
                    selected={sortDir === "desc"}
                    onChange={() => setSortDir("desc")}
                  />
                </s-stack>
              </s-box>
            </s-stack>
          </s-popover>
        </s-stack>
      </s-grid>

      {/* Full-bleed rule at the toolbar's bottom edge: the negative margins
          cancel the surrounding 0.5rem padding so the line sits flush
          against the table header with no white gap. */}
      <div style={{ marginInline: -8, marginBlockEnd: -8 }}>
        <s-divider />
      </div>
    </s-stack>
  );

  return (
    <s-page heading="Rules">
      <s-button slot="primary-action" variant="primary" href="/app/rules/new">
        New rule
      </s-button>

      {rules.length === 0 ? (
        <s-section>
          <s-stack
            direction="block"
            gap="small-200"
            alignItems="center"
            paddingBlock="large-400"
            paddingInline="base"
          >
            <s-heading>Create channel rules</s-heading>
            <s-paragraph color="subdued">
              Keep certain products in just Shopify or just Square. Products
              covered by a rule aren&rsquo;t flagged when they&rsquo;re missing
              from the other channel.
            </s-paragraph>
            <s-button variant="primary" href="/app/rules/new">
              New rule
            </s-button>
          </s-stack>
        </s-section>
      ) : (
        <s-section padding="none" accessibilityLabel="Channel rules">
          {visible.length === 0 ? (
            <>
              <s-box padding="small-200">{renderToolbar()}</s-box>
              <s-stack
                direction="block"
                gap="small-200"
                alignItems="center"
                paddingBlock="large-400"
                paddingInline="base"
              >
                <s-heading>Nothing in this view</s-heading>
                <s-paragraph color="subdued">
                  {query ? "Try a different search term" : EMPTY_TAB_COPY[tab]}
                </s-paragraph>
              </s-stack>
            </>
          ) : (
            <s-table>
              {selectedIds.size > 0 ? (
                <s-box
                  slot="filters"
                  padding="small"
                  background="strong"
                  borderRadius="base"
                >
                  <s-stack
                    direction="inline"
                    gap="small-200"
                    alignItems="center"
                  >
                    <s-button
                      variant="tertiary"
                      commandFor="rules-selection-menu"
                    >
                      {selectedIds.size} selected
                    </s-button>
                    <s-menu
                      id="rules-selection-menu"
                      accessibilityLabel="Selection actions"
                    >
                      {!allSelected ? (
                        <s-button onClick={() => toggleAll(true)}>
                          Select all {visibleIds.length} on page
                        </s-button>
                      ) : null}
                      <s-button onClick={() => setSelectedIds(new Set())}>
                        Unselect all
                      </s-button>
                    </s-menu>
                    <s-button
                      variant="secondary"
                      disabled={busy}
                      commandFor="rules-mark-menu"
                    >
                      Mark as
                    </s-button>
                    <s-menu
                      id="rules-mark-menu"
                      accessibilityLabel="Mark selected rules as"
                    >
                      <s-button onClick={() => submitSelection("activate")}>
                        Active
                      </s-button>
                      <s-button onClick={() => submitSelection("deactivate")}>
                        Inactive
                      </s-button>
                    </s-menu>
                    <s-button
                      variant="secondary"
                      tone="critical"
                      disabled={busy}
                      onClick={() => submitSelection("delete")}
                    >
                      Delete
                    </s-button>
                  </s-stack>
                </s-box>
              ) : (
                renderToolbar("filters")
              )}

              <s-table-header-row>
                <s-table-header listSlot="primary">
                  {/* Checkbox lives inside the rule column (matching the row
                      cells' grid + gap) so the checkbox-to-rule distance is
                      one small gap, not a whole table column. */}
                  <s-stack direction="inline" gap="small" alignItems="center">
                    <s-checkbox
                      label="Select all rules on this page"
                      labelAccessibilityVisibility="exclusive"
                      {...(allSelected ? { checked: true } : {})}
                      {...(someSelected ? { indeterminate: true } : {})}
                      onChange={(event) =>
                        toggleAll(event.currentTarget.checked)
                      }
                    />
                    Rule
                  </s-stack>
                </s-table-header>
                <s-table-header listSlot="inline">Status</s-table-header>
                <s-table-header listSlot="labeled">Channel</s-table-header>
                <s-table-header listSlot="labeled" format="numeric">
                  <span style={{ whiteSpace: "nowrap" }}>
                    Products impacted
                  </span>
                </s-table-header>
                <s-table-header listSlot="labeled">
                  <span style={{ whiteSpace: "nowrap" }}>Last updated</span>
                </s-table-header>
                <s-table-header listSlot="labeled">
                  <span style={{ whiteSpace: "nowrap" }}>Created on</span>
                </s-table-header>
              </s-table-header-row>
              <s-table-body>
                {visible.map((rule) => (
                  <s-table-row
                    key={rule.id}
                    clickDelegate={`rule-link-${rule.id}`}
                  >
                    <s-table-cell>
                      <s-grid
                        gridTemplateColumns="auto minmax(220px, 1fr)"
                        minInlineSize="260px"
                        gap="small"
                        alignItems="center"
                      >
                        <s-checkbox
                          label={`Select rule ${rule.description}`}
                          labelAccessibilityVisibility="exclusive"
                          {...(selectedIds.has(rule.id)
                            ? { checked: true }
                            : {})}
                          onChange={(event) =>
                            toggleRow(rule.id, event.currentTarget.checked)
                          }
                        />
                        {/* 1fr text column + auto icon column pins every
                            note icon to the right edge of the Rule column
                            so the icons align across rows. */}
                        <s-grid
                          gridTemplateColumns="1fr auto"
                          gap="small-200"
                          alignItems="center"
                        >
                          {/* Not an s-link: the row title styles as normal
                              strong text, like the admin's index tables —
                              the whole row is the click target (via the
                              clickDelegate above), so the title doesn't
                              need to advertise itself as a link. */}
                          <TruncatedText maxWidth={420}>
                            <s-clickable
                              id={`rule-link-${rule.id}`}
                              href={`/app/rules/${rule.id}`}
                              accessibilityLabel={`Open rule ${rule.description}`}
                            >
                              <s-text type="strong" color="base">
                                {rule.description}
                              </s-text>
                            </s-clickable>
                          </TruncatedText>
                          {rule.notes && (
                            <>
                              <s-icon
                                type="note"
                                color="subdued"
                                interestFor={`rule-note-${rule.id}`}
                              />
                              <s-tooltip id={`rule-note-${rule.id}`}>
                                {rule.notes}
                              </s-tooltip>
                            </>
                          )}
                        </s-grid>
                      </s-grid>
                    </s-table-cell>
                    <s-table-cell>
                      {rule.enabled ? (
                        <s-badge tone="success">Active</s-badge>
                      ) : (
                        <s-badge tone="neutral">Inactive</s-badge>
                      )}
                    </s-table-cell>
                    <s-table-cell>
                      <PlatformBadge platform={rule.platform} />
                    </s-table-cell>
                    <s-table-cell>{rule.impacted ?? "—"}</s-table-cell>
                    <s-table-cell>
                      <span style={{ whiteSpace: "nowrap" }}>
                        {rule.updatedLabel}
                      </span>
                    </s-table-cell>
                    <s-table-cell>
                      <span style={{ whiteSpace: "nowrap" }}>
                        {rule.createdLabel}
                      </span>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      )}

      <FooterHelp />
    </s-page>
  );
}
