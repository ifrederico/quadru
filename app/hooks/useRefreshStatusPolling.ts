import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";

interface RefreshLogLike {
  status: string;
}

const DEFAULT_STATUS_PATH = "/app/refresh/status";
const DEFAULT_POLL_INTERVAL_MS = 2000;

/**
 * Keeps a loader's refresh-log snapshot current while a refresh is running.
 * The fetcher's load function is held in a ref so a render cannot accidentally
 * restart the interval, and the route is revalidated exactly once when the
 * observed run reaches a terminal state.
 */
export function useRefreshStatusPolling<TLog extends RefreshLogLike>(
  initialLog: TLog | null,
  {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    statusPath = DEFAULT_STATUS_PATH,
  }: {
    pollIntervalMs?: number;
    statusPath?: string;
  } = {},
) {
  const statusFetcher = useFetcher<{ log: TLog | null }>();
  const revalidator = useRevalidator();
  const loadRef = useRef(statusFetcher.load);
  loadRef.current = statusFetcher.load;

  const liveLog = statusFetcher.data?.log ?? initialLog;
  const isRunning = liveLog?.status === "RUNNING";

  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => {
      loadRef.current(statusPath);
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [isRunning, pollIntervalMs, statusPath]);

  const wasRunningRef = useRef(isRunning);
  useEffect(() => {
    if (wasRunningRef.current && !isRunning) {
      revalidator.revalidate();
    }
    wasRunningRef.current = isRunning;
  }, [isRunning, revalidator]);

  return { liveLog, isRunning };
}
