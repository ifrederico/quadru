import { useCallback, useEffect, useRef, useState } from "react";

export type SequentialQueuePhase =
  | "idle"
  | "running"
  | "done"
  | "canceled"
  | "aborted";

type TerminalQueuePhase = Exclude<
  SequentialQueuePhase,
  "idle" | "running"
>;

/**
 * Drives one fetcher-backed item at a time. Product-specific submission and
 * response classification stay with the caller; cancellation, pacing,
 * in-flight tracking, and terminal transitions live here once.
 */
export function useSequentialFetcherQueue<TItem, TData>({
  idle,
  data,
  paceMs,
  submit,
  onResult,
  onSettled,
}: {
  idle: boolean;
  data: TData | undefined;
  paceMs: number;
  submit: (item: TItem) => void;
  onResult: (
    item: TItem,
    data: TData | undefined,
  ) => "continue" | "abort" | void;
  onSettled?: (phase: TerminalQueuePhase) => void;
}) {
  const [phase, setPhaseState] = useState<SequentialQueuePhase>("idle");
  const [total, setTotal] = useState(0);
  const [completedCount, setCompletedCount] = useState(0);
  const [current, setCurrent] = useState<TItem | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [tick, setTick] = useState(0);

  const phaseRef = useRef<SequentialQueuePhase>("idle");
  const queueRef = useRef<TItem[]>([]);
  const inFlightRef = useRef<TItem | null>(null);
  const cancelRequestedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitRef = useRef(submit);
  const onResultRef = useRef(onResult);
  const onSettledRef = useRef(onSettled);
  submitRef.current = submit;
  onResultRef.current = onResult;
  onSettledRef.current = onSettled;

  const setPhase = useCallback((next: SequentialQueuePhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const start = (items: TItem[]) => {
    if (items.length === 0 || phaseRef.current === "running") return;
    clearTimer();
    queueRef.current = [...items];
    inFlightRef.current = null;
    cancelRequestedRef.current = false;
    setCancelRequested(false);
    setCompletedCount(0);
    setCurrent(null);
    setTotal(items.length);
    setPhase("running");
  };

  const cancel = () => {
    if (phaseRef.current !== "running") return;
    cancelRequestedRef.current = true;
    setCancelRequested(true);
  };

  const reset = () => {
    clearTimer();
    queueRef.current = [];
    inFlightRef.current = null;
    cancelRequestedRef.current = false;
    setCancelRequested(false);
    setCompletedCount(0);
    setCurrent(null);
    setTotal(0);
    setPhase("idle");
  };

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (phase !== "running" || !idle) return;

    const completed = inFlightRef.current;
    if (completed !== null) {
      inFlightRef.current = null;
      setCurrent(null);
      const disposition = onResultRef.current(completed, data);
      setCompletedCount((count) => count + 1);

      if (disposition === "abort") {
        queueRef.current = [];
        setPhase("aborted");
        return;
      }
      if (queueRef.current.length === 0) {
        setPhase("done");
        return;
      }
      if (cancelRequestedRef.current) {
        queueRef.current = [];
        setPhase("canceled");
        return;
      }

      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setTick((value) => value + 1);
      }, paceMs);
      return;
    }

    if (cancelRequestedRef.current) {
      queueRef.current = [];
      setPhase("canceled");
      return;
    }

    const next = queueRef.current.shift();
    if (next === undefined) {
      setPhase("done");
      return;
    }
    inFlightRef.current = next;
    setCurrent(next);
    submitRef.current(next);
  }, [clearTimer, data, idle, paceMs, phase, setPhase, tick]);

  const previousPhaseRef = useRef<SequentialQueuePhase>("idle");
  useEffect(() => {
    const previous = previousPhaseRef.current;
    previousPhaseRef.current = phase;
    if (
      previous === "running" &&
      phase !== "running" &&
      phase !== "idle"
    ) {
      onSettledRef.current?.(phase);
    }
  }, [phase]);

  return {
    phase,
    total,
    completedCount,
    current,
    cancelRequested,
    start,
    cancel,
    reset,
  };
}
