import { Prisma, type PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import type { ShopifyOrderLineDisclosure } from "../analytics/customer-redaction";

export const COMPLIANCE_DATA_REQUEST_DEADLINE_DAYS = 30;
const DEADLINE_MS =
  COMPLIANCE_DATA_REQUEST_DEADLINE_DAYS * 24 * 60 * 60 * 1_000;

/** Shopify's stable data_request.id, normalized without retaining customer data. */
export function normalizeShopifyDataRequestId(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error("customers/data_request payload is missing data_request.id");
  }
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) || !Number.isInteger(value))
  ) {
    throw new Error("customers/data_request data_request.id is invalid");
  }
  const normalized = String(value).trim();
  if (!normalized) {
    throw new Error("customers/data_request data_request.id is empty");
  }
  return normalized;
}

/**
 * Preserve only resource identities needed to answer the request. In
 * particular, the payload's customer object, email, and addresses never cross
 * this boundary.
 */
export function normalizeRequestedOrderIds(
  values: readonly unknown[],
): string[] {
  const ids = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (
      typeof value === "number" &&
      (!Number.isFinite(value) || !Number.isInteger(value))
    ) {
      continue;
    }
    const id = String(value).trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

export function complianceDataRequestDueAt(receivedAt: Date): Date {
  return new Date(receivedAt.getTime() + DEADLINE_MS);
}

export interface OpenComplianceDataRequestInput {
  shop: string;
  shopifyRequestId: unknown;
  ordersRequested: readonly unknown[];
  receivedAt?: Date;
}

/**
 * Persist the obligation before querying the ledger. Redelivery uses the
 * (shop, Shopify request id) unique key and never reopens or extends an existing
 * case: its original receivedAt, dueAt, status, and completion timestamp win.
 */
export async function openComplianceDataRequest(
  input: OpenComplianceDataRequestInput,
  db: PrismaClient = prisma,
) {
  const shopifyRequestId = normalizeShopifyDataRequestId(
    input.shopifyRequestId,
  );
  const receivedAt = input.receivedAt ?? new Date();
  const requestedOrderIds = normalizeRequestedOrderIds(input.ordersRequested);

  return db.complianceDataRequest.upsert({
    where: {
      shop_shopifyRequestId: {
        shop: input.shop,
        shopifyRequestId,
      },
    },
    create: {
      shop: input.shop,
      shopifyRequestId,
      requestedOrderIds: requestedOrderIds as Prisma.InputJsonValue,
      disclosureSummary: [],
      status: "OPEN",
      receivedAt,
      dueAt: complianceDataRequestDueAt(receivedAt),
    },
    // The first accepted delivery is authoritative. A redelivery must not
    // move the clock, reopen the case, or restore resource ids scrubbed when an
    // operator completed it.
    update: {},
  });
}

export async function attachComplianceDisclosureSummary(
  input: {
    shop: string;
    shopifyRequestId: unknown;
    disclosures: readonly ShopifyOrderLineDisclosure[];
    generatedAt?: Date;
  },
  db: PrismaClient = prisma,
) {
  const shopifyRequestId = normalizeShopifyDataRequestId(
    input.shopifyRequestId,
  );
  const disclosureSummary = input.disclosures.map((entry) => ({
    orderId: entry.orderId,
    lineCount: entry.lineCount,
  }));

  const summaryGeneratedAt = input.generatedAt ?? new Date();
  const result = await db.complianceDataRequest.updateMany({
    where: {
      shop: input.shop,
      shopifyRequestId,
      status: "OPEN",
    },
    data: {
      disclosureSummary: disclosureSummary as Prisma.InputJsonValue,
      summaryGeneratedAt,
    },
  });
  if (result.count === 1) {
    return { updated: true, summaryGeneratedAt };
  }

  // A completion racing this summary intentionally wins. Any other missing
  // match means the durable case disappeared, so the webhook must not
  // acknowledge and lose the obligation.
  const current = await db.complianceDataRequest.findUnique({
    where: {
      shop_shopifyRequestId: {
        shop: input.shop,
        shopifyRequestId,
      },
    },
    select: { status: true },
  });
  if (current?.status === "FULFILLED") {
    return { updated: false, summaryGeneratedAt: null };
  }
  throw new Error("Compliance data request disappeared before summary commit");
}

export interface ComplianceDataRequestListItem {
  id: string;
  shop: string;
  shopifyRequestId: string;
  requestedOrderIds: Prisma.JsonValue;
  disclosureSummary: Prisma.JsonValue;
  summaryGeneratedAt: Date | null;
  receivedAt: Date;
  dueAt: Date;
  overdue: boolean;
}

/** Earliest-deadline-first operator queue. Only OPEN cases are returned. */
export async function listOpenComplianceDataRequests(
  input: { limit?: number; now?: Date } = {},
  db: PrismaClient = prisma,
): Promise<ComplianceDataRequestListItem[]> {
  const limit = Math.min(500, Math.max(1, input.limit ?? 100));
  const now = input.now ?? new Date();
  const rows = await db.complianceDataRequest.findMany({
    where: { status: "OPEN" },
    orderBy: [{ dueAt: "asc" }, { receivedAt: "asc" }],
    take: limit,
    select: {
      id: true,
      shop: true,
      shopifyRequestId: true,
      requestedOrderIds: true,
      disclosureSummary: true,
      summaryGeneratedAt: true,
      receivedAt: true,
      dueAt: true,
    },
  });

  return rows.map((row) => ({
    ...row,
    overdue: row.dueAt.getTime() <= now.getTime(),
  }));
}

export interface ComplianceDataRequestMetrics {
  open: number;
  overdue: number;
  missingSummary: number;
}

/** Every OPEN case needs operator action, even before it becomes overdue. */
export function complianceDataRequestQueueNeedsAttention(
  metrics: ComplianceDataRequestMetrics,
): boolean {
  return metrics.open > 0;
}

/** Small count-only seam suitable for an operator check or external monitor. */
export async function complianceDataRequestMetrics(
  now: Date = new Date(),
  db: PrismaClient = prisma,
): Promise<ComplianceDataRequestMetrics> {
  const [open, overdue, missingSummary] = await Promise.all([
    db.complianceDataRequest.count({ where: { status: "OPEN" } }),
    db.complianceDataRequest.count({
      where: { status: "OPEN", dueAt: { lte: now } },
    }),
    db.complianceDataRequest.count({
      where: { status: "OPEN", summaryGeneratedAt: null },
    }),
  ]);
  return { open, overdue, missingSummary };
}

/**
 * Completion is an explicit operator action. It is guarded on OPEN and on a
 * generated summary, so a repeated command is a no-op and an incomplete case
 * cannot be closed accidentally.
 */
export async function markComplianceDataRequestFulfilled(
  id: string,
  completedAt: Date = new Date(),
  db: PrismaClient = prisma,
): Promise<boolean> {
  const result = await db.complianceDataRequest.updateMany({
    where: {
      id,
      status: "OPEN",
      summaryGeneratedAt: { not: null },
    },
    data: {
      status: "FULFILLED",
      completedAt,
      // The deadline/status record remains for audit, but resource ids and the
      // disclosure itself are no longer needed after confirmed delivery.
      requestedOrderIds: [],
      disclosureSummary: [],
    },
  });
  return result.count === 1;
}
