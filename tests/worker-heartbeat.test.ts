import { beforeEach, describe, expect, it } from "vitest";

import {
  SYNC_JOB_DRAIN_LOOP,
  WORKER_MAX_IN_FLIGHT_MS,
  WORKER_STALE_INTERVAL_MULTIPLIER,
  getWorkerHealth,
  markLoopTick,
  markWorkerLoopProgress,
  registerLoopHeartbeat,
  resetWorkerHealthForTests,
  resetWorkerHeartbeat,
} from "../app/.server/worker-heartbeat";

const START = 1_700_000_000_000;
const INTERVAL_MS = 1_000;

beforeEach(() => {
  resetWorkerHealthForTests();
  resetWorkerHeartbeat(START);
  registerLoopHeartbeat(SYNC_JOB_DRAIN_LOOP, INTERVAL_MS, START);
});

describe("markWorkerLoopProgress (to-do.md P2-10.5)", () => {
  it("keeps a long crawl that is still turning pages off the stale list", () => {
    // A 100-page catalog rebuild runs 20-30 minutes, well past
    // WORKER_MAX_IN_FLIGHT_MS. Without a progress stamp a SUCCEEDING crawl
    // marks the drain stale, which fails the /readyz worker check and can fail
    // a deploy.
    markLoopTick(SYNC_JOB_DRAIN_LOOP, START, true);

    const probeAt = START + WORKER_MAX_IN_FLIGHT_MS + 1;
    expect(getWorkerHealth(probeAt).staleLoops).toEqual([SYNC_JOB_DRAIN_LOOP]);

    markWorkerLoopProgress(SYNC_JOB_DRAIN_LOOP, probeAt - 1);

    expect(getWorkerHealth(probeAt).staleLoops).toEqual([]);
    expect(getWorkerHealth(probeAt).loops[0]).toMatchObject({
      inFlight: true,
      idleMs: 1,
    });
  });

  it("still reports a pass that stops progressing, so the budget keeps meaning something", () => {
    markLoopTick(SYNC_JOB_DRAIN_LOOP, START, true);
    markWorkerLoopProgress(SYNC_JOB_DRAIN_LOOP, START + 60_000);

    // Progress bought another WORKER_MAX_IN_FLIGHT_MS from the stamp, not
    // amnesty: a loop that then wedges is reported exactly as before.
    const wedgedAt = START + 60_000 + WORKER_MAX_IN_FLIGHT_MS + 1;
    expect(getWorkerHealth(wedgedAt).staleLoops).toEqual([SYNC_JOB_DRAIN_LOOP]);
  });

  it("refuses to stamp a loop that is not in flight", () => {
    // "This loop stopped being scheduled at all" is the other failure the
    // heartbeat catches, and nothing outside the loop may hide it. A caller
    // running the job directly (a test, a script) must not be able to hold an
    // idle loop's clock open.
    markWorkerLoopProgress(SYNC_JOB_DRAIN_LOOP, START + 60_000);

    const staleAt = START + INTERVAL_MS * WORKER_STALE_INTERVAL_MULTIPLIER + 1;
    expect(getWorkerHealth(staleAt).staleLoops).toEqual([SYNC_JOB_DRAIN_LOOP]);
  });

  it("is a no-op for a loop name this process never registered", () => {
    markWorkerLoopProgress("no-such-loop", START + 1);

    expect(getWorkerHealth(START).loops.map((loop) => loop.name)).toEqual([
      SYNC_JOB_DRAIN_LOOP,
    ]);
  });
});
