import prisma from "../db.server";

/** Comparison windows offered by the metrics bar's range picker. */
const METRIC_RANGES = ["today", "last7", "last30"] as const;
export type MetricRange = (typeof METRIC_RANGES)[number];

// "Today" compares against yesterday's final counts, the others against the
// day the window opens on.
const RANGE_OFFSET_DAYS: Record<MetricRange, number> = {
  today: 1,
  last7: 7,
  last30: 30,
};

/** Rows older than the longest range are useless as baselines; the margin
 *  lets a "30 days ago" lookup survive gaps in usage. */
const KEEP_DAYS = 45;

export type CatalogCounts = Record<string, number>;

function utcDayString(daysAgo: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

/** Records today's counts (last write wins, so a day's row ends up holding
 *  its final state) and returns each range's baseline: the most recent day
 *  on or before the range's start, falling back to the oldest recorded day
 *  so young installs still show movement instead of a month of em dashes.
 *  Null means there is no history before today at all. */
export async function trackCatalogHistory(
  shop: string,
  counts: CatalogCounts,
  options: { seedBaseline: boolean },
): Promise<Record<MetricRange, CatalogCounts | null>> {
  const today = utcDayString(0);
  await prisma.catalogCountsDay.upsert({
    where: { shop_day: { shop, day: today } },
    create: { shop, day: today, counts },
    update: { counts },
  });

  // Newest first, so "latest day on or before the target" is a plain find.
  let history = await prisma.catalogCountsDay.findMany({
    where: { shop, day: { lt: today } },
    orderBy: { day: "desc" },
  });

  if (history.length === 0 && options.seedBaseline) {
    // First sighting after the initial sync settles: freeze these counts as
    // yesterday's baseline so an import or export made today moves the
    // trend arrows immediately, instead of a full day of em dashes. Callers
    // hold seeding off while the first catalog pull is still running — a
    // mid-download snapshot would be a nonsense starting point. Create-only:
    // a later call must not overwrite the frozen starting point.
    const seeded = await prisma.catalogCountsDay.upsert({
      where: { shop_day: { shop, day: utcDayString(1) } },
      create: { shop, day: utcDayString(1), counts },
      update: {},
    });
    history = [seeded];
  }

  // Housekeeping, detached: a failed prune never blocks the metrics.
  void prisma.catalogCountsDay
    .deleteMany({ where: { shop, day: { lt: utcDayString(KEEP_DAYS) } } })
    .catch((error) => {
      console.error(`Catalog history prune failed for shop ${shop}`, error);
    });

  const baselineFor = (range: MetricRange): CatalogCounts | null => {
    const target = utcDayString(RANGE_OFFSET_DAYS[range]);
    const row =
      history.find((entry) => entry.day <= target) ?? history.at(-1) ?? null;
    return row ? (row.counts as CatalogCounts) : null;
  };

  return {
    today: baselineFor("today"),
    last7: baselineFor("last7"),
    last30: baselineFor("last30"),
  };
}
