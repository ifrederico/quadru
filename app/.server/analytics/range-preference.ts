import prisma from "../../db.server";
import { DEFAULT_PRESET } from "../../lib/analytics-periods";
import {
  parseRangePreference,
  type RangePreference,
} from "./request";

const DEFAULT_RANGE_PREFERENCE: RangePreference = {
  preset: DEFAULT_PRESET,
  start: null,
  end: null,
};

export async function getAnalyticsRangePreference(
  shop: string,
): Promise<RangePreference> {
  const row = await prisma.shopSettings.findUnique({
    where: { shop },
    select: {
      analyticsRangePreset: true,
      analyticsRangeStart: true,
      analyticsRangeEnd: true,
    },
  });

  if (!row) return DEFAULT_RANGE_PREFERENCE;
  return {
    preset: row.analyticsRangePreset,
    start: row.analyticsRangeStart,
    end: row.analyticsRangeEnd,
  };
}

/** Validate and save one picker selection. Older concurrent saves cannot win. */
export async function saveAnalyticsRangePreference(
  shop: string,
  formData: FormData,
): Promise<boolean> {
  const rawPreset = formData.get("preset");
  if (typeof rawPreset !== "string") return false;

  const rawSelectedAt = formData.get("selectedAt");
  if (typeof rawSelectedAt !== "string") return false;
  const selectedAt = new Date(rawSelectedAt);
  if (
    Number.isNaN(selectedAt.getTime()) ||
    selectedAt.toISOString() !== rawSelectedAt
  ) {
    return false;
  }

  const params = new URLSearchParams({ preset: rawPreset });
  const rawStart = formData.get("start");
  const rawEnd = formData.get("end");
  if (typeof rawStart === "string") params.set("start", rawStart);
  if (typeof rawEnd === "string") params.set("end", rawEnd);

  const preference = parseRangePreference(params);
  if (!preference) return false;

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.shopSettings.createMany({
        data: [{ shop }],
        skipDuplicates: true,
      });
      return tx.shopSettings.updateMany({
        where: {
          shop,
          OR: [
            { analyticsRangeSelectedAt: null },
            { analyticsRangeSelectedAt: { lt: selectedAt } },
          ],
        },
        data: {
          analyticsRangePreset: preference.preset,
          analyticsRangeStart: preference.start,
          analyticsRangeEnd: preference.end,
          analyticsRangeSelectedAt: selectedAt,
        },
      });
    });
    return result.count === 1;
  } catch (error) {
    console.warn(`Failed to save analytics range for ${shop}.`, error);
    return false;
  }
}
