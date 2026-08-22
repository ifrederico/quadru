import { useRef, useState } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

import { classifyImportResult, type BulkImportClassification } from "../lib/bulk-import";
import { useSequentialFetcherQueue } from "../hooks/useSequentialFetcherQueue";
import type { SquareItemImportActionData } from "./SquareItemImport";

export interface SquareBulkImportItem {
  squareItemId: string;
  name: string;
}

type BulkImportPhase = "idle" | "running" | "done" | "canceled" | "aborted";

// Every result the queue records; "abort" stops the run instead of ever
// landing in the results map, so it's excluded here.
type BulkImportResultEntry = Exclude<BulkImportClassification, { status: "abort" }>;

// Paces submissions between items so a large selection doesn't hammer the
// Shopify API; each import is its own request, one at a time.
const IMPORT_PACING_MS = 300;

export function useSquareBulkImport({
  onSettled,
}: { onSettled?: () => void } = {}) {
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<SquareItemImportActionData>();

  const [results, setResults] = useState<Map<string, BulkImportResultEntry>>(
    new Map(),
  );
  const [uploadImages, setUploadImages] = useState(true);
  const uploadImagesRef = useRef(true);

  const start = (items: SquareBulkImportItem[]) => {
    uploadImagesRef.current = uploadImages;
    setResults(new Map());
    queue.start(items);
  };

  const reset = () => {
    setResults(new Map());
    queue.reset();
  };

  const queue = useSequentialFetcherQueue<
    SquareBulkImportItem,
    SquareItemImportActionData
  >({
    idle: fetcher.state === "idle",
    data: fetcher.data,
    paceMs: IMPORT_PACING_MS,
    submit: (item) => {
      fetcher.submit(
        {
          intent: "import-item",
          squareItemId: item.squareItemId,
          uploadImage: uploadImagesRef.current ? "true" : "false",
        },
        { method: "post" },
      );
    },
    onResult: (item, data) => {
      const classified = classifyImportResult(data);
      if (classified.status === "abort") return "abort";
      setResults((previous) => {
        const next = new Map(previous);
        next.set(item.squareItemId, classified);
        return next;
      });
      return "continue";
    },
    onSettled: () => {
      onSettled?.();
      revalidator.revalidate();

      const importedCount = [...results.values()].filter(
        (entry) => entry.status === "imported",
      ).length;
      if (importedCount > 0) {
        shopify.toast.show(
          importedCount === 1
            ? "1 item imported to Shopify as a draft"
            : `${importedCount} items imported to Shopify as drafts`,
        );
      }
    },
  });

  return {
    phase: queue.phase as BulkImportPhase,
    results,
    total: queue.total,
    uploadImages,
    setUploadImages,
    cancelRequested: queue.cancelRequested,
    start,
    cancel: queue.cancel,
    reset,
  };
}

export type SquareBulkImportController = ReturnType<typeof useSquareBulkImport>;

function summaryLine(results: Map<string, BulkImportResultEntry>): string {
  const counts = { imported: 0, blocked: 0, failed: 0 };
  for (const entry of results.values()) counts[entry.status] += 1;
  return `${counts.imported} imported · ${counts.blocked} skipped · ${counts.failed} failed`;
}

function ResultGroup({
  title,
  entries,
}: {
  title: string;
  entries: Array<{ id: string; name: string; reason?: string }>;
}) {
  if (entries.length === 0) return null;

  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{`${title} (${entries.length})`}</s-text>
      <s-stack direction="block" gap="small-300">
        {entries.map((entry) => (
          <s-stack key={entry.id} direction="block" gap="small-100">
            <s-text>{entry.name}</s-text>
            {entry.reason && <s-text color="subdued">{entry.reason}</s-text>}
          </s-stack>
        ))}
      </s-stack>
    </s-stack>
  );
}

function ResultGroups({
  results,
  itemNameById,
}: {
  results: Map<string, BulkImportResultEntry>;
  itemNameById: Map<string, string>;
}) {
  const grouped = {
    imported: [] as Array<{ id: string; name: string; reason?: string }>,
    blocked: [] as Array<{ id: string; name: string; reason?: string }>,
    failed: [] as Array<{ id: string; name: string; reason?: string }>,
  };

  for (const [id, entry] of results) {
    grouped[entry.status].push({
      id,
      name: itemNameById.get(id) ?? id,
      reason: "reason" in entry ? entry.reason : undefined,
    });
  }

  return (
    <s-stack direction="block" gap="base">
      <ResultGroup title="Imported" entries={grouped.imported} />
      <ResultGroup title="Skipped" entries={grouped.blocked} />
      <ResultGroup title="Failed" entries={grouped.failed} />
    </s-stack>
  );
}

export function SquareBulkImportModal({
  modalId,
  selectedItems,
  itemNameById,
  controller,
}: {
  modalId: string;
  // Live selection, used only for the confirm step's count and to kick off
  // the run; once started the run tracks its own queue and is unaffected by
  // later selection changes (the page clears selection as soon as it ends).
  selectedItems: SquareBulkImportItem[];
  itemNameById: Map<string, string>;
  controller: SquareBulkImportController;
}) {
  const count = selectedItems.length;
  const terminal =
    controller.phase === "done" ||
    controller.phase === "canceled" ||
    controller.phase === "aborted";
  const inProgressCount = Math.min(controller.results.size + 1, controller.total);

  return (
    <s-modal
      id={modalId}
      heading="Import to Shopify"
      size="large"
      // Dismissing mid-run (Esc, the close affordance) is a cancel, not a
      // hard reset: reset would silently drop the queue and the results with
      // no summary or toast. Cancel stops after the in-flight item and the
      // terminal state is there to review on reopen.
      onAfterHide={() =>
        controller.phase === "running" ? controller.cancel() : controller.reset()
      }
    >
      {controller.phase === "idle" && (
        <s-stack direction="block" gap="base">
          <s-paragraph>
            {`Import ${count} item${count === 1 ? "" : "s"} to Shopify as drafts`}
          </s-paragraph>
          <s-checkbox
            label="Upload item images"
            {...(controller.uploadImages ? { checked: true } : {})}
            onChange={(event) =>
              controller.setUploadImages(event.currentTarget.checked)
            }
          />
          <s-text color="subdued">
            Items that aren&rsquo;t ready to import are skipped, each with a
            reason.
          </s-text>
        </s-stack>
      )}

      {controller.phase === "running" && (
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-spinner accessibilityLabel="Importing" size="base" />
            <s-text>{`Importing ${inProgressCount} of ${controller.total}`}</s-text>
          </s-stack>
          <ResultGroups results={controller.results} itemNameById={itemNameById} />
        </s-stack>
      )}

      {terminal && (
        <s-stack direction="block" gap="base">
          {controller.phase === "aborted" && (
            <s-banner tone="critical">
              <s-paragraph>
                Quadru needs permission to create Shopify products. Reopen the
                app to approve the updated permissions.
              </s-paragraph>
            </s-banner>
          )}
          <s-text type="strong">{summaryLine(controller.results)}</s-text>
          <ResultGroups results={controller.results} itemNameById={itemNameById} />
        </s-stack>
      )}

      {controller.phase === "idle" && (
        <>
          <s-button
            slot="primary-action"
            variant="primary"
            disabled={count === 0}
            onClick={() => controller.start(selectedItems)}
          >
            Import to Shopify
          </s-button>
          <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
            Cancel
          </s-button>
        </>
      )}

      {controller.phase === "running" && (
        <s-button
          slot="secondary-actions"
          disabled={controller.cancelRequested}
          onClick={controller.cancel}
        >
          {controller.cancelRequested ? "Canceling…" : "Cancel"}
        </s-button>
      )}

      {terminal && (
        <s-button
          slot="primary-action"
          variant="primary"
          commandFor={modalId}
          command="--hide"
        >
          Done
        </s-button>
      )}
    </s-modal>
  );
}
