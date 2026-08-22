import { Prisma } from "@prisma/client";

import prisma from "../db.server";
import {
  parseRuleConditions,
  type RuleCondition,
  type RulePlatform,
} from "../lib/rules";

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as unknown as Prisma.InputJsonValue;
}

export interface PlatformRuleSummary {
  id: string;
  platform: RulePlatform;
  enabled: boolean;
  conditions: RuleCondition[];
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Skips rows whose `conditions` fail validation — a bad row must not take
 *  the page down. */
export async function listPlatformRules(
  shop: string,
): Promise<PlatformRuleSummary[]> {
  const rows = await prisma.platformRule.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
  });

  const rules: PlatformRuleSummary[] = [];
  for (const row of rows) {
    const conditions = parseRuleConditions(row.conditions);
    if (!conditions) continue;
    rules.push({
      id: row.id,
      platform: row.platform as RulePlatform,
      enabled: row.enabled,
      conditions,
      notes: row.notes,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return rules;
}

export async function createPlatformRule(
  shop: string,
  input: {
    platform: RulePlatform;
    conditions: RuleCondition[];
    notes: string | null;
  },
): Promise<PlatformRuleSummary> {
  const row = await prisma.platformRule.create({
    data: {
      shop,
      platform: input.platform,
      conditions: toJson(input.conditions),
      notes: input.notes,
    },
  });

  return {
    id: row.id,
    platform: row.platform as RulePlatform,
    enabled: row.enabled,
    conditions: input.conditions,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getPlatformRule(
  shop: string,
  id: string,
): Promise<PlatformRuleSummary | null> {
  const row = await prisma.platformRule.findFirst({ where: { id, shop } });
  if (!row) return null;
  const conditions = parseRuleConditions(row.conditions);
  if (!conditions) return null;
  return {
    id: row.id,
    platform: row.platform as RulePlatform,
    enabled: row.enabled,
    conditions,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function updatePlatformRule(
  shop: string,
  id: string,
  input: {
    platform: RulePlatform;
    conditions: RuleCondition[];
    notes: string | null;
  },
): Promise<void> {
  await prisma.platformRule.updateMany({
    where: { id, shop },
    data: {
      platform: input.platform,
      conditions: toJson(input.conditions),
      notes: input.notes,
    },
  });
}

/** Shop-scoped writes — never touch rows by id alone (multi-tenant safety). */
export async function deletePlatformRules(
  shop: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  await prisma.platformRule.deleteMany({ where: { id: { in: ids }, shop } });
}

export async function setPlatformRulesEnabled(
  shop: string,
  ids: string[],
  enabled: boolean,
): Promise<void> {
  if (ids.length === 0) return;
  await prisma.platformRule.updateMany({
    where: { id: { in: ids }, shop },
    data: { enabled },
  });
}
