import { describe, expect, it } from "vitest";

import {
  MAX_INTERACTIVE_TOTAL_WAIT_MS,
  PROVIDER_CALL_BUDGETS,
  assertProviderBudget,
  classifyProviderOutcome,
  computeProviderBackoffMs,
  resolveProviderBudget,
  runProviderCall,
  signalFromThrown,
  throttleWaitMs,
  type ProviderCallLogRecord,
  type ProviderCallSurface,
  type ProviderOutcomeSignal,
} from "../app/.server/provider-call-policy";

// -----------------------------------------------------------------------
// A deterministic clock. `sleep` advances it (so backoff is charged against
// the operation deadline exactly as it is in production), and scheduled
// timeouts fire when the clock passes them — which is how a test drives the
// per-attempt AbortSignal without real timers.
// -----------------------------------------------------------------------
function fakeClock(start = 0) {
  let t = start;
  const timers: Array<{ at: number; fn: () => void; done: boolean }> = [];
  const waits: number[] = [];

  const fire = () => {
    for (const timer of timers) {
      if (!timer.done && timer.at <= t) {
        timer.done = true;
        timer.fn();
      }
    }
  };

  return {
    waits,
    now: () => t,
    advance(ms: number) {
      t += ms;
      fire();
    },
    scheduleTimeout(ms: number, fn: () => void) {
      const timer = { at: t + ms, fn, done: false };
      timers.push(timer);
      return () => {
        timer.done = true;
      };
    },
    async sleep(ms: number) {
      waits.push(ms);
      t += ms;
      fire();
    },
  };
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function collectLogs() {
  const records: ProviderCallLogRecord[] = [];
  return { records, log: (record: ProviderCallLogRecord) => void records.push(record) };
}

interface RunOverrides {
  surface?: ProviderCallSurface;
  idempotency?: "READ" | "IDEMPOTENT" | "NON_IDEMPOTENT";
}

// A call whose every attempt returns the same signal, driven by the fake clock.
function runWithSignals(
  clock: ReturnType<typeof fakeClock>,
  signals: ProviderOutcomeSignal[],
  overrides: RunOverrides & {
    budget?: Partial<(typeof PROVIDER_CALL_BUDGETS)["WORKER"]>;
    log?: (record: ProviderCallLogRecord) => void;
  } = {},
) {
  let index = 0;
  return runProviderCall<ProviderOutcomeSignal>({
    provider: "SQUARE",
    operation: "test.operation",
    surface: overrides.surface ?? "WORKER",
    idempotency: overrides.idempotency ?? "IDEMPOTENT",
    budget: overrides.budget,
    attempt: async () => {
      const signal = signals[Math.min(index, signals.length - 1)];
      index += 1;
      return signal;
    },
    classifyResult: (value) => value,
    now: clock.now,
    sleep: clock.sleep,
    scheduleTimeout: clock.scheduleTimeout,
    random: () => 0.5,
    log: overrides.log ?? (() => {}),
  });
}

describe("budget invariants", () => {
  it("accepts every built-in budget", () => {
    for (const [surface, budget] of Object.entries(PROVIDER_CALL_BUDGETS)) {
      expect(() => assertProviderBudget(budget, surface)).not.toThrow();
    }
  });

  it("keeps non-resumable surfaces structurally unable to wait through a 30s backoff", () => {
    for (const surface of ["WEBHOOK", "INTERACTIVE"] as const) {
      const budget = PROVIDER_CALL_BUDGETS[surface];
      expect(budget.resumable).toBe(false);
      expect(budget.maxWaitMs * (budget.maxAttempts - 1)).toBeLessThanOrEqual(
        MAX_INTERACTIVE_TOTAL_WAIT_MS,
      );
      expect(budget.maxWaitMs).toBeLessThan(30_000);
    }
    // Workers are the only surface allowed to sit through a long backoff,
    // because giving up there just leaves a durable row for the next claim.
    expect(PROVIDER_CALL_BUDGETS.WORKER.resumable).toBe(true);
  });

  it("rejects a non-resumable budget that could wait through a long backoff", () => {
    expect(() =>
      assertProviderBudget({
        ...PROVIDER_CALL_BUDGETS.INTERACTIVE,
        backoffMaxMs: 30_000,
        maxWaitMs: 30_000,
      }),
    ).toThrow(/not resumable but could wait/);
  });

  it("rejects a non-resumable budget that holds a request open too long", () => {
    expect(() =>
      assertProviderBudget({
        ...PROVIDER_CALL_BUDGETS.INTERACTIVE,
        operationTimeoutMs: 60_000,
      }),
    ).toThrow(/not resumable but allows/);
  });

  it("rejects incoherent budgets", () => {
    expect(() =>
      assertProviderBudget({
        ...PROVIDER_CALL_BUDGETS.WORKER,
        attemptTimeoutMs: 200_000,
      }),
    ).toThrow(/attemptTimeoutMs must not exceed operationTimeoutMs/);
    expect(() =>
      assertProviderBudget({ ...PROVIDER_CALL_BUDGETS.WORKER, maxAttempts: 0 }),
    ).toThrow(/maxAttempts must be a positive/);
    expect(() =>
      assertProviderBudget({ ...PROVIDER_CALL_BUDGETS.WORKER, maxWaitMs: 10 }),
    ).toThrow(/backoffMaxMs must not exceed maxWaitMs/);
  });

  it("validates caller overrides through resolveProviderBudget", () => {
    expect(resolveProviderBudget("WEBHOOK")).toBe(PROVIDER_CALL_BUDGETS.WEBHOOK);
    expect(resolveProviderBudget("WORKER", { maxAttempts: 2 }).maxAttempts).toBe(2);
    expect(() =>
      resolveProviderBudget("WEBHOOK", { maxWaitMs: 30_000, backoffMaxMs: 30_000 }),
    ).toThrow(/not resumable but could wait/);
  });
});

describe("classifyProviderOutcome", () => {
  it("treats a clean response as success", () => {
    expect(classifyProviderOutcome({ httpStatus: 200 }, "READ").outcome).toBe(
      "SUCCESS",
    );
    expect(classifyProviderOutcome({}, "NON_IDEMPOTENT").outcome).toBe("SUCCESS");
  });

  it("retries a throttle at every idempotency level", () => {
    for (const idempotency of ["READ", "IDEMPOTENT", "NON_IDEMPOTENT"] as const) {
      const result = classifyProviderOutcome({ httpStatus: 429 }, idempotency);
      expect(result.outcome).toBe("THROTTLED");
      expect(result.retryable).toBe(true);
    }
    const gql = classifyProviderOutcome(
      { httpStatus: 200, graphqlErrorCodes: ["THROTTLED"] },
      "NON_IDEMPOTENT",
    );
    expect(gql.outcome).toBe("THROTTLED");
    expect(gql.retryable).toBe(true);
  });

  it("retries an ambiguous outcome only when a repeat cannot double-apply", () => {
    for (const signal of [
      { httpStatus: 500 },
      { httpStatus: 503 },
      { httpStatus: 408 },
      { transport: "NETWORK" as const },
      { transport: "TIMEOUT" as const },
      { transport: "ABORTED" as const },
      { httpStatus: 200, graphqlErrorCodes: ["INTERNAL_SERVER_ERROR"] },
    ]) {
      expect(classifyProviderOutcome(signal, "IDEMPOTENT")).toMatchObject({
        outcome: "AMBIGUOUS",
        retryable: true,
      });
      expect(classifyProviderOutcome(signal, "READ")).toMatchObject({
        outcome: "AMBIGUOUS",
        retryable: true,
      });
      expect(classifyProviderOutcome(signal, "NON_IDEMPOTENT")).toMatchObject({
        outcome: "AMBIGUOUS",
        retryable: false,
      });
    }
  });

  it("never retries auth rejections", () => {
    for (const signal of [
      { httpStatus: 401 },
      { httpStatus: 403 },
      { httpStatus: 200, graphqlErrorCodes: ["ACCESS_DENIED"] },
    ]) {
      const result = classifyProviderOutcome(signal, "READ");
      expect(result.outcome).toBe("AUTH");
      expect(result.retryable).toBe(false);
    }
  });

  it("fails closed on definitive statuses and unrecognised GraphQL codes", () => {
    for (const signal of [
      { httpStatus: 400 },
      { httpStatus: 404 },
      { httpStatus: 422 },
      { httpStatus: 200, graphqlErrorCodes: ["SHOP_INACTIVE"] },
      { httpStatus: 200, graphqlErrorCodes: ["MAX_COST_EXCEEDED"] },
      // An unknown code must never be guessed into a retry — that is how a
      // non-idempotent write gets applied twice.
      { httpStatus: 200, graphqlErrorCodes: ["SOME_FUTURE_CODE"] },
    ]) {
      const result = classifyProviderOutcome(signal, "READ");
      expect(result.outcome).toBe("TERMINAL");
      expect(result.retryable).toBe(false);
    }
  });

  it("lets a terminal GraphQL code win over a throttle in the same response", () => {
    expect(
      classifyProviderOutcome(
        { httpStatus: 200, graphqlErrorCodes: ["THROTTLED", "MAX_COST_EXCEEDED"] },
        "READ",
      ),
    ).toMatchObject({ outcome: "TERMINAL", retryable: false });
    expect(
      classifyProviderOutcome(
        { httpStatus: 200, graphqlErrorCodes: ["THROTTLED", "ACCESS_DENIED"] },
        "READ",
      ),
    ).toMatchObject({ outcome: "AUTH", retryable: false });
  });

  it("prefers the HTTP status over a body that also carries codes", () => {
    expect(
      classifyProviderOutcome(
        { httpStatus: 401, graphqlErrorCodes: ["THROTTLED"] },
        "READ",
      ).outcome,
    ).toBe("AUTH");
  });

  it("surfaces the provider's own wait hint", () => {
    expect(
      classifyProviderOutcome({ httpStatus: 429, retryAfterSeconds: 30 }, "READ")
        .retryAfterMs,
    ).toBe(30_000);
    expect(
      classifyProviderOutcome(
        {
          httpStatus: 200,
          graphqlErrorCodes: ["THROTTLED"],
          throttleStatus: { currentlyAvailable: 100, restoreRate: 50 },
          requestedQueryCost: 300,
        },
        "READ",
      ).retryAfterMs,
    ).toBe(4_000);
  });

  it("maps thrown transport errors", () => {
    expect(signalFromThrown(abortError()).transport).toBe("ABORTED");
    expect(signalFromThrown(new Error("ECONNRESET")).transport).toBe("NETWORK");
  });
});

describe("throttleWaitMs", () => {
  it("returns null when the bucket already covers the query", () => {
    expect(
      throttleWaitMs({ currentlyAvailable: 900, restoreRate: 50 }, 300),
    ).toBeNull();
    expect(throttleWaitMs(null, 300)).toBeNull();
    expect(throttleWaitMs({ currentlyAvailable: 0, restoreRate: 0 }, 300)).toBeNull();
  });

  it("waits for the deficit to restore", () => {
    expect(throttleWaitMs({ currentlyAvailable: 10, restoreRate: 50 }, 60)).toBe(
      1_000,
    );
    // Without a stated cost, wait one restore tick rather than guessing.
    expect(throttleWaitMs({ currentlyAvailable: 0, restoreRate: 50 }, null)).toBe(
      1_000,
    );
  });
});

describe("computeProviderBackoffMs", () => {
  it("grows exponentially inside an equal-jitter envelope", () => {
    const budget = PROVIDER_CALL_BUDGETS.WORKER;
    expect(computeProviderBackoffMs({ budget, attempt: 1, random: () => 0 })).toBe(
      500,
    );
    expect(computeProviderBackoffMs({ budget, attempt: 1, random: () => 1 })).toBe(
      1_000,
    );
    expect(computeProviderBackoffMs({ budget, attempt: 3, random: () => 0 })).toBe(
      2_000,
    );
    expect(
      computeProviderBackoffMs({ budget, attempt: 99, random: () => 1 }),
    ).toBe(30_000);
  });

  it("raises the floor to the provider's hint but never past maxWaitMs", () => {
    expect(
      computeProviderBackoffMs({
        budget: PROVIDER_CALL_BUDGETS.WORKER,
        attempt: 1,
        retryAfterMs: 30_000,
        random: () => 0,
      }),
    ).toBe(30_000);
    // The same 30s Retry-After on an HTTP-request-bound surface is clamped.
    expect(
      computeProviderBackoffMs({
        budget: PROVIDER_CALL_BUDGETS.WEBHOOK,
        attempt: 1,
        retryAfterMs: 30_000,
        random: () => 0,
      }),
    ).toBe(400);
    expect(
      computeProviderBackoffMs({
        budget: PROVIDER_CALL_BUDGETS.INTERACTIVE,
        attempt: 1,
        retryAfterMs: 30_000,
        random: () => 0,
      }),
    ).toBe(750);
  });
});

describe("runProviderCall", () => {
  it("returns the first clean result without waiting", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(clock, [{ httpStatus: 200 }]);
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.totalWaitMs).toBe(0);
    expect(clock.waits).toEqual([]);
  });

  it("retries a throttle and succeeds", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(clock, [
      { httpStatus: 429, retryAfterSeconds: 1 },
      { httpStatus: 200 },
    ]);
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(clock.waits).toEqual([1_000]);
  });

  it("never resends an ambiguous non-idempotent write", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(clock, [{ httpStatus: 503 }], {
      idempotency: "NON_IDEMPOTENT",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.outcome).toBe("AMBIGUOUS");
    expect(result.retryable).toBe(false);
    expect(result.attempts).toBe(1);
    expect(clock.waits).toEqual([]);
  });

  it("stops immediately on a terminal or auth outcome", async () => {
    const clock = fakeClock();
    const auth = await runWithSignals(clock, [{ httpStatus: 401 }]);
    expect(auth.ok).toBe(false);
    if (auth.ok) return;
    expect(auth.outcome).toBe("AUTH");
    expect(auth.attempts).toBe(1);
    expect(clock.waits).toEqual([]);
  });

  it("stops after the attempt budget and reports it as still retryable", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(clock, [{ httpStatus: 429 }], {
      surface: "WORKER",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.attempts).toBe(PROVIDER_CALL_BUDGETS.WORKER.maxAttempts);
    expect(result.reason).toMatch(/attempt budget exhausted/);
    expect(result.retryable).toBe(true);
    expect(result.resumable).toBe(true);
  });

  // The headline P2-9.1 guarantee.
  it("never waits through a 30s provider backoff inside a webhook request", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(
      clock,
      [{ httpStatus: 429, retryAfterSeconds: 30 }],
      { surface: "WEBHOOK" },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.totalWaitMs).toBeLessThanOrEqual(
      PROVIDER_CALL_BUDGETS.WEBHOOK.maxWaitMs,
    );
    expect(clock.now()).toBeLessThan(
      PROVIDER_CALL_BUDGETS.WEBHOOK.operationTimeoutMs,
    );
    // The work is still worth doing — just not here. resumable false plus
    // retryable true is the "hand it to the durable worker" answer.
    expect(result.retryable).toBe(true);
    expect(result.resumable).toBe(false);
  });

  it("honours the same 30s hint on a resumable worker surface", async () => {
    const clock = fakeClock();
    await runWithSignals(clock, [{ httpStatus: 429, retryAfterSeconds: 30 }], {
      surface: "WORKER",
      budget: { maxAttempts: 2 },
    });
    expect(clock.waits).toEqual([30_000]);
  });

  it("refuses a backoff that would not fit the remaining operation budget", async () => {
    const clock = fakeClock();
    const result = await runWithSignals(
      clock,
      [{ httpStatus: 429, retryAfterSeconds: 30 }],
      {
        surface: "WORKER",
        budget: { operationTimeoutMs: 40_000, attemptTimeoutMs: 5_000, maxAttempts: 5 },
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // One 30s wait fits inside the 40s budget; a second one does not, so the
    // run stops instead of sleeping past its own deadline.
    expect(clock.waits).toEqual([30_000]);
    expect(result.attempts).toBe(2);
    expect(result.reason).toMatch(/retry does not fit the WORKER budget/);
    expect(result.retryable).toBe(true);
    expect(clock.now()).toBeLessThanOrEqual(40_000);
  });

  it("aborts an attempt that outlives its per-attempt deadline", async () => {
    const clock = fakeClock();
    let sawAbort = false;
    const result = await runProviderCall<string>({
      provider: "SHOPIFY",
      operation: "test.hang",
      surface: "WORKER",
      idempotency: "NON_IDEMPOTENT",
      budget: { maxAttempts: 1 },
      attempt: async (ctx) => {
        clock.advance(ctx.attemptDeadlineMs + 1);
        if (ctx.signal.aborted) {
          sawAbort = true;
          throw abortError();
        }
        return "never";
      },
      now: clock.now,
      sleep: clock.sleep,
      scheduleTimeout: clock.scheduleTimeout,
      log: () => {},
    });
    expect(sawAbort).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Nothing landed is NOT provable, so a non-idempotent write is not resent.
    expect(result.outcome).toBe("AMBIGUOUS");
    expect(result.retryable).toBe(false);
    expect(result.attempts).toBe(1);
  });

  it("caps the per-attempt deadline at what is left of the operation", async () => {
    const clock = fakeClock();
    const seen: number[] = [];
    await runProviderCall<ProviderOutcomeSignal>({
      provider: "SQUARE",
      operation: "test.deadline",
      surface: "WORKER",
      idempotency: "READ",
      budget: { operationTimeoutMs: 30_000, attemptTimeoutMs: 20_000, maxAttempts: 3 },
      attempt: async (ctx) => {
        seen.push(ctx.attemptDeadlineMs);
        return { httpStatus: 429, retryAfterSeconds: 15 };
      },
      classifyResult: (value) => value,
      now: clock.now,
      sleep: clock.sleep,
      scheduleTimeout: clock.scheduleTimeout,
      random: () => 0,
      log: () => {},
    });
    // First attempt gets the full 20s; after a 15s wait only 15s remain.
    expect(seen).toEqual([20_000, 15_000]);
  });

  it("stops hard when the caller aborts", async () => {
    const clock = fakeClock();
    const controller = new AbortController();
    const result = await runProviderCall<string>({
      provider: "SQUARE",
      operation: "test.caller-abort",
      surface: "WORKER",
      idempotency: "READ",
      signal: controller.signal,
      attempt: async () => {
        controller.abort();
        throw abortError();
      },
      now: clock.now,
      sleep: clock.sleep,
      scheduleTimeout: clock.scheduleTimeout,
      log: () => {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.outcome).toBe("TERMINAL");
    expect(result.reason).toBe("caller aborted");
    expect(result.attempts).toBe(1);
    expect(clock.waits).toEqual([]);
  });

  it("refuses to start when the caller has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const result = await runProviderCall<string>({
      provider: "SQUARE",
      operation: "test.pre-abort",
      surface: "WORKER",
      idempotency: "READ",
      signal: controller.signal,
      attempt: async () => {
        called = true;
        return "nope";
      },
      log: () => {},
    });
    expect(called).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(0);
  });

  it("yields promptly when the caller aborts DURING a backoff sleep", async () => {
    const clock = fakeClock();
    const controller = new AbortController();
    let attempts = 0;
    const result = await runProviderCall<ProviderOutcomeSignal>({
      provider: "SQUARE",
      operation: "test.abort-during-backoff",
      surface: "WORKER",
      idempotency: "READ",
      signal: controller.signal,
      attempt: async () => {
        attempts += 1;
        // A retryable outcome, so the driver schedules a backoff wait.
        return { httpStatus: 429, retryAfterSeconds: 1 };
      },
      classifyResult: (value) => value,
      now: clock.now,
      scheduleTimeout: clock.scheduleTimeout,
      sleep: async (ms) => {
        // The caller (worker shutdown) aborts WHILE the backoff wait is in
        // flight — the exact case the plain setTimeout sleep used to ignore.
        controller.abort();
        await clock.sleep(ms);
      },
      random: () => 0.5,
      log: () => {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.outcome).toBe("TERMINAL");
    expect(result.reason).toMatch(/aborted/);
    // The second attempt never ran: the backoff yielded to the abort instead of
    // finishing the sleep and running one more full attempt.
    expect(attempts).toBe(1);
  });

  it("stops instead of running another attempt when the caller aborts as an attempt resolves", async () => {
    // A signal that reports aborted only AFTER the first attempt resolves
    // (retryable, so a backoff would follow) — the pre-loop check cannot catch
    // it and the post-attempt branch requires a RAISED attempt, so the backoff
    // re-check / top-of-loop re-check is what must stop the second attempt.
    let aborted = false;
    const signal = {
      get aborted() {
        return aborted;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    const clock = fakeClock();
    let attempts = 0;
    const result = await runProviderCall<ProviderOutcomeSignal>({
      provider: "SQUARE",
      operation: "test.abort-top-of-loop",
      surface: "WORKER",
      idempotency: "READ",
      signal,
      attempt: async () => {
        attempts += 1;
        aborted = true; // the caller cancels as this attempt resolves
        return { httpStatus: 429, retryAfterSeconds: 1 };
      },
      classifyResult: (value) => value,
      now: clock.now,
      scheduleTimeout: clock.scheduleTimeout,
      sleep: clock.sleep,
      random: () => 0.5,
      log: () => {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.outcome).toBe("TERMINAL");
    expect(result.reason).toMatch(/aborted/);
    expect(attempts).toBe(1);
  });

  it("emits one structured record per attempt with no payloads or tokens", async () => {
    const clock = fakeClock();
    const { records, log } = collectLogs();
    await runWithSignals(
      clock,
      [
        {
          httpStatus: 429,
          retryAfterSeconds: 1,
          providerRequestId: "req-1",
          throttleStatus: { currentlyAvailable: 10, restoreRate: 50 },
        },
        { httpStatus: 200, providerRequestId: "req-2" },
      ],
      { surface: "WORKER", log },
    );
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      provider: "SQUARE",
      operation: "test.operation",
      surface: "WORKER",
      attempt: 1,
      outcome: "THROTTLED",
      httpStatus: 429,
      providerRequestId: "req-1",
      throttleAvailable: 10,
      throttleRestoreRate: 50,
      waitMs: 1_000,
      terminal: false,
    });
    expect(records[1]).toMatchObject({
      attempt: 2,
      outcome: "SUCCESS",
      waitMs: 0,
      terminal: true,
    });
    const serialized = JSON.stringify(records);
    expect(serialized).not.toMatch(/token|Bearer|password/i);
  });
});
