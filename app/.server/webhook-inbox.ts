// -----------------------------------------------------------------------
// Durable webhook inbox (to-do.md P1-2.1).
//
// Every provider webhook delivery must be recorded and committed here BEFORE
// the receiving route returns 2xx, so an acknowledged delivery can never be
// lost to a crash between "durably accepted" and "processed". This mirrors
// the persist-before-external-effect shape of the outbound ProviderOperation
// ledger (P1-1.1) and PendingSquareExport, applied to the INBOUND side: the
// exact bytes the provider sent are preserved verbatim (never re-serialized)
// so a worker parses the SAME payload the provider delivered.
//
// This module is deliberately narrow: an atomic enqueue/deduplication helper
// keyed on the unique (provider, deliveryId) identity, so a provider
// redelivery — Shopify's at-least-once retries, or a merchant resending a
// Square event — dedupes onto the original row instead of reprocessing.
// Wiring webhook routes to call this (P1-2.2) and the leased worker that
// drains PENDING/RETRYABLE rows (P1-2.3) are separate, later work.
// -----------------------------------------------------------------------

import { Prisma, type PrismaClient, type WebhookInboxStatus } from "@prisma/client";

import prisma from "../db.server";

// Accepts the base client or an interactive-transaction client, mirroring the
// LedgerDb alias in provider-operation-ledger.ts, so a caller can enqueue
// inside an enclosing transaction when it has one.
type WebhookInboxDb = PrismaClient | Prisma.TransactionClient;

export type WebhookInboxProvider = "SHOPIFY" | "SQUARE";

export interface EnqueueWebhookDeliveryInput {
  provider: WebhookInboxProvider;
  /** The provider's own delivery/event identity: Shopify's
   *  X-Shopify-Webhook-Id header, or Square's event_id. Unique per provider —
   *  a redelivery of the same event must be called with the same value. */
  deliveryId: string;
  /** The tenant this event belongs to: a Shopify shop domain, or a Square
   *  merchant_id. Resolving a Square merchant to one or more shops is a
   *  P1-2.2/worker concern, not this module's. */
  shopOrMerchantId: string;
  /** The event kind: Shopify's X-Shopify-Topic, or Square's `type`. */
  topic: string;
  /** The EXACT bytes the provider sent, preserved verbatim:
   *  JSON.stringify(payload) for Shopify, or Square's exact verified raw
   *  request body string. Never re-serialized. */
  payload: string;
  /** The provider's own timestamp for when the underlying change occurred
   *  (e.g. Square's occurred_at), when the payload carries one. */
  sourceOccurredAt?: Date | null;
}

interface WebhookInboxRecord {
  id: string;
  provider: string;
  deliveryId: string;
  shopOrMerchantId: string;
  topic: string;
  payload: string;
  sourceOccurredAt: Date | null;
  receivedAt: Date;
  status: WebhookInboxStatus;
  attempts: number;
}

export interface EnqueueWebhookDeliveryResult {
  /** The durable row for this delivery — the ORIGINAL accepted row on a
   *  duplicate, never a caller's rebuild. */
  record: WebhookInboxRecord;
  /** True when (provider, deliveryId) was already durably accepted before
   *  this call — a redelivery. The route should still return 2xx: durability
   *  was already achieved by the original accept, and a worker (P1-2.3)
   *  processes the row at most once regardless of how many times it was
   *  delivered. */
  isDuplicate: boolean;
}

/**
 * Thrown when a (provider, deliveryId) already recorded with one delivery's
 * identity is reused with different topic/shop/merchant identity or a
 * different payload. A legitimate redelivery of the same event is always
 * byte-identical on these fields; a mismatch means the id is being reused for
 * a different event (a bug, or a provider identity collision), which would
 * silently corrupt or drop the original event if accepted. Fail closed:
 * nothing is written, and the original row is left intact.
 */
export class WebhookInboxIdentityMismatchError extends Error {
  readonly provider: WebhookInboxProvider;
  readonly deliveryId: string;

  constructor(provider: WebhookInboxProvider, deliveryId: string) {
    super(
      `Webhook delivery ${provider}:${deliveryId} was already recorded with a different topic, tenant, or payload; refusing to accept a mismatched redelivery under the same delivery id. The originally recorded event is preserved.`,
    );
    this.name = "WebhookInboxIdentityMismatchError";
    this.provider = provider;
    this.deliveryId = deliveryId;
  }
}

function toRecord(row: {
  id: string;
  provider: string;
  deliveryId: string;
  shopOrMerchantId: string;
  topic: string;
  payload: string;
  sourceOccurredAt: Date | null;
  receivedAt: Date;
  status: WebhookInboxStatus;
  attempts: number;
}): WebhookInboxRecord {
  return {
    id: row.id,
    provider: row.provider,
    deliveryId: row.deliveryId,
    shopOrMerchantId: row.shopOrMerchantId,
    topic: row.topic,
    payload: row.payload,
    sourceOccurredAt: row.sourceOccurredAt,
    receivedAt: row.receivedAt,
    status: row.status,
    attempts: row.attempts,
  };
}

/**
 * Durably record — and commit — one webhook delivery, deduplicating on the
 * unique (provider, deliveryId) identity so a redelivery is harmless.
 *
 * Atomicity: this attempts a plain `create` first (the common case — a new
 * delivery). If the unique index rejects it (P2002), a row for this
 * (provider, deliveryId) already exists — the create/conflict race is closed
 * by the index itself, exactly like acquireRefreshLock's lock-steal check —
 * so this reads back and returns THAT original row instead of creating a
 * second one or overwriting it. Only a genuine `P2002` on this delivery's own
 * unique constraint is treated as a duplicate; any other failure (a real DB
 * error) propagates so the caller does not treat an unrecorded delivery as
 * accepted.
 *
 * On a duplicate, the stored row's topic/shopOrMerchantId/payload must match
 * this call's — otherwise the delivery id is being reused for a different
 * event, which throws WebhookInboxIdentityMismatchError instead of silently
 * returning the (wrong) original row.
 */
export async function enqueueWebhookDelivery(
  input: EnqueueWebhookDeliveryInput,
  db: WebhookInboxDb = prisma,
): Promise<EnqueueWebhookDeliveryResult> {
  try {
    const created = await db.webhookInbox.create({
      data: {
        provider: input.provider,
        deliveryId: input.deliveryId,
        shopOrMerchantId: input.shopOrMerchantId,
        topic: input.topic,
        payload: input.payload,
        sourceOccurredAt: input.sourceOccurredAt ?? null,
      },
    });
    return { record: toRecord(created), isDuplicate: false };
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      // A real DB failure (or any other error): fail closed. The caller must
      // NOT treat this delivery as durably accepted.
      throw error;
    }
  }

  const existing = await db.webhookInbox.findUnique({
    where: {
      provider_deliveryId: {
        provider: input.provider,
        deliveryId: input.deliveryId,
      },
    },
  });
  if (!existing) {
    // The conflicting row was deleted between the failed create and this
    // read (never expected in practice — the retention sweep deliberately
    // never prunes this table, because (provider, deliveryId) is the durable
    // anti-replay record, so only uninstall teardown deletes rows). Propagate
    // rather than silently re-creating, so a genuinely lost row surfaces
    // instead of masking a bug.
    throw new Error(
      `Webhook delivery ${input.provider}:${input.deliveryId} conflicted on insert but no row was found on read-back.`,
    );
  }

  const sameIdentity =
    existing.topic === input.topic &&
    existing.shopOrMerchantId === input.shopOrMerchantId &&
    existing.payload === input.payload;
  if (!sameIdentity) {
    throw new WebhookInboxIdentityMismatchError(
      input.provider,
      input.deliveryId,
    );
  }

  return { record: toRecord(existing), isDuplicate: true };
}
