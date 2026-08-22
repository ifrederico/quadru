import { vi } from "vitest";

import prisma from "../../app/db.server";

/** One persisted SidekickSkuEntry row, as the read model selects it. */
export interface SidekickEntryRow {
  source: string;
  sourceId: string;
  sku: string;
  normalizedSku: string;
  name: string | null;
  variant: string | null;
  category: string | null;
  status: string | null;
  inventory: number | null;
  priceCents: number | null;
  currency: string | null;
}

export function entryRow(
  sku: string,
  overrides: Partial<SidekickEntryRow> = {},
): SidekickEntryRow {
  return {
    source: "SHOPIFY",
    sourceId: `variant-${sku}`,
    sku,
    normalizedSku: sku.trim().normalize("NFKC").toUpperCase(),
    name: "Tea",
    variant: "Default Title",
    category: "Tea",
    status: "ACTIVE",
    inventory: 3,
    priceCents: 1000,
    currency: null,
    ...overrides,
  };
}

type Nullable = string | null;

function minOf(values: Nullable[]): Nullable {
  const present = values.filter((value): value is string => value !== null);
  if (present.length === 0) return null;
  return present.reduce((left, right) => (right < left ? right : left));
}

function maxOf(values: Nullable[]): Nullable {
  const present = values.filter((value): value is string => value !== null);
  if (present.length === 0) return null;
  return present.reduce((left, right) => (right > left ? right : left));
}

interface GroupByArgs {
  by: string[];
  where?: { category?: { in?: string[]; not?: null } };
  orderBy?: unknown;
  take?: number;
}

function sameMembers(left: string[], right: string[]): boolean {
  return (
    left.length === right.length && right.every((key) => left.includes(key))
  );
}

interface FindManyArgs {
  where?: { normalizedSku?: string | { in?: string[] } };
  take?: number;
}

function orderDirection(orderBy: unknown, key: string): "asc" | "desc" {
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  for (const clause of clauses) {
    const value = (clause as Record<string, unknown> | undefined)?.[key];
    if (value === "asc" || value === "desc") return value;
  }
  return "asc";
}

/**
 * Serve the read model's SKU-entry queries from one row fixture.
 *
 * The recommendation path aggregates in SQL (`groupBy`) while the collision
 * check and `lookup_sku` still read rows (`findMany`), so a single fixture has
 * to answer both shapes. Deriving all of them from the same rows is what keeps
 * a test's stub honest: it cannot accidentally describe a database state that
 * no real table could hold.
 */
export function stubSidekickSkuEntries(
  rows: SidekickEntryRow[],
  options: {
    /** Which candidate SKUs the collision check should report as occupied. */
    occupied?: (candidates: string[]) => string[];
  } = {},
): void {
  const occupied =
    options.occupied ??
    ((candidates: string[]) =>
      candidates.filter((candidate) =>
        rows.some((row) => row.normalizedSku === candidate),
      ));

  vi.mocked(prisma.sidekickSkuEntry.findMany).mockImplementation((async (
    args: FindManyArgs,
  ) => {
    const filter = args?.where?.normalizedSku;
    if (filter && typeof filter === "object") {
      return occupied(filter.in ?? []).map((normalizedSku) => ({
        normalizedSku,
      }));
    }
    if (typeof filter === "string") {
      const matches = rows.filter((row) => row.normalizedSku === filter);
      return args?.take ? matches.slice(0, args.take) : matches;
    }
    return args?.take ? rows.slice(0, args.take) : rows;
  }) as never);

  vi.mocked(prisma.sidekickSkuEntry.groupBy).mockImplementation((async (
    args: GroupByArgs,
  ) => {
    if (sameMembers(args.by, ["category", "normalizedSku"])) {
      // The tie evidence: one row per (label, distinct SKU) pair, for the tied
      // labels only. Distinct pairs, not rows, because that is what GROUP BY
      // returns and what the overlap rule counts; a stub that returned one row
      // per source would inflate a label's own SKU set with duplicates.
      const selected = args.where?.category?.in ?? [];
      const pairs = new Map<
        string,
        { category: string; normalizedSku: string }
      >();
      for (const row of rows) {
        if (row.category === null || !selected.includes(row.category)) continue;
        // Joined on NUL, the one character a label cannot contain, so two
        // different pairs cannot collide into one.
        pairs.set(`${row.category}\0${row.normalizedSku}`, {
          category: row.category,
          normalizedSku: row.normalizedSku,
        });
      }
      const groups = [...pairs.values()].sort(
        (left, right) =>
          left.category.localeCompare(right.category) ||
          left.normalizedSku.localeCompare(right.normalizedSku),
      );
      return args.take ? groups.slice(0, args.take) : groups;
    }

    if (args.by[0] === "category") {
      // Prisma applies `category: { not: null }` in SQL, so the stub has to as
      // well: without it the NULL group spends one of the label-space slots and
      // the truncation probe fires on a shop that never overflowed.
      const excludeNull = args.where?.category?.not === null;
      const counts = new Map<Nullable, number>();
      for (const row of rows) {
        if (excludeNull && row.category === null) continue;
        counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
      }
      const groups = [...counts.entries()]
        .sort(([, left], [, right]) => right - left)
        // `_count: { category: true }` in production, so the aggregate comes
        // back keyed by the column, not `_all`. A stub of the wrong shape is a
        // stub that cannot catch a caller reading the wrong key.
        .map(([category, count]) => ({ category, _count: { category: count } }));
      return args.take ? groups.slice(0, args.take) : groups;
    }

    const selected = args.where?.category?.in;
    const scoped = selected
      ? rows.filter(
          (row) => row.category !== null && selected.includes(row.category),
        )
      : rows;
    const grouped = new Map<string, SidekickEntryRow[]>();
    for (const row of scoped) {
      const group = grouped.get(row.normalizedSku) ?? [];
      group.push(row);
      grouped.set(row.normalizedSku, group);
    }
    const direction = orderDirection(args.orderBy, "normalizedSku");
    const groups = [...grouped.entries()]
      .sort(([left], [right]) =>
        direction === "desc"
          ? right.localeCompare(left)
          : left.localeCompare(right),
      )
      .map(([normalizedSku, group]) => ({
        normalizedSku,
        _min: {
          sku: minOf(group.map((row) => row.sku)),
          name: minOf(group.map((row) => row.name)),
          variant: minOf(group.map((row) => row.variant)),
          category: minOf(group.map((row) => row.category)),
        },
        _max: {
          sku: maxOf(group.map((row) => row.sku)),
          name: maxOf(group.map((row) => row.name)),
          variant: maxOf(group.map((row) => row.variant)),
          category: maxOf(group.map((row) => row.category)),
        },
      }));
    return args.take ? groups.slice(0, args.take) : groups;
  }) as never);
}

/** The ordinary largest-sample fixture: ASCII, one category, no surprises. */
export function largeAsciiCatalog(count = 2_500): SidekickEntryRow[] {
  return Array.from({ length: count }, (_, index) =>
    entryRow(`ITEM-${String(index + 1).padStart(5, "0")}`),
  );
}

/**
 * The same size in CJK. Three UTF-8 bytes and three estimated tokens per
 * character, so this is the fixture that separates a byte budget from a token
 * budget: it is roughly three times as expensive per character as the ASCII one
 * while looking the same length.
 */
export function largeCjkCatalog(count = 2_500): SidekickEntryRow[] {
  const names = ["高山烏龍茶", "日月潭紅茶", "文山包種茶", "凍頂烏龍茶"];
  return Array.from({ length: count }, (_, index) =>
    entryRow(`茶${String(index + 1).padStart(5, "0")}`, {
      name: `${names[index % names.length]}${index}`,
      variant: `${(index % 8) + 1}兩`,
      category: "台灣茶葉",
    }),
  );
}

/** Astral characters everywhere a string can be, including the SKU. */
export function largeEmojiCatalog(count = 2_500): SidekickEntryRow[] {
  const emoji = ["🍵", "🫖", "🍶", "🧋"];
  return Array.from({ length: count }, (_, index) =>
    entryRow(
      `${emoji[index % emoji.length]}-${String(index + 1).padStart(5, "0")}`,
      {
        name: `${emoji[index % emoji.length].repeat(12)} blend ${index}`,
        variant: `${emoji[(index + 1) % emoji.length]} 100g`,
        category: "🍵 Tea",
      },
    ),
  );
}

/**
 * High-entropy text: no repeated substrings for a BPE merge table to compress,
 * which is the worst case for any estimate that assumes ordinary prose.
 */
export function largeHighEntropyCatalog(count = 2_500): SidekickEntryRow[] {
  const alphabet = "aA0zZ9-_/#@$%&*+~^";
  const noise = (seed: number, length: number) =>
    Array.from(
      { length },
      (_, index) => alphabet[(seed * 31 + index * 17) % alphabet.length],
    ).join("");
  return Array.from({ length: count }, (_, index) =>
    entryRow(`${noise(index, 18)}${index}`, {
      name: noise(index + 7, 60),
      variant: noise(index + 13, 24),
      category: noise(index % 9, 20),
    }),
  );
}
