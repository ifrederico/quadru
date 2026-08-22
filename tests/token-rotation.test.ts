import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  currentTokenKeyId,
  decryptToken,
  encryptToken,
  reencryptToken,
  tokenKeyIdOf,
} from "../app/.server/square/crypto";
import {
  ROTATE_SQUARE_TOKENS_JOB,
  TOKEN_ROTATION_SHOP,
  runTokenRotationJob,
  verifyTokensUnderKey,
  type ConnectionTokenRow,
  type TokenRotationJobDeps,
  type TransferGanRow,
} from "../app/.server/square/token-rotation-job";
import type { SyncJobContext, LeasedSyncJob } from "../app/.server/sync-jobs";

// P3-14.2 — dual-read / single-write Square token key rotation.
//
// No DB and no network: the connection store and the SyncJob context are
// in-memory fakes, so this suite exercises the crypto registry and the resumable
// sweep logic directly. Real-Postgres crash/resume is proved by the sibling
// token-rotation.postgres.test.ts.

// Two throwaway 32-byte keys, distinct from setup.ts's SQUARE_TOKEN_ENCRYPTION_KEY.
const OLD_KEY = "1".repeat(64);
const NEW_KEY = "2".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Encrypt a value while the module's current key id is pinned to `keyId`, with
 *  `keys` as the registry — used to plant tokens "written under the old key". */
function encryptUnder(
  plaintext: string,
  keyId: string,
  keys: Record<string, string>,
): string {
  vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", keyId);
  vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEYS", JSON.stringify(keys));
  return encryptToken(plaintext);
}

/** A pre-versioning legacy blob, encrypted with setup.ts's single key. */
function legacyEnvelope(plaintext: string): string {
  const key = Buffer.from(process.env.SQUARE_TOKEN_ENCRYPTION_KEY!, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

// --------------------------------------------------------------------------
// Crypto: dual-read / single-write registry
// --------------------------------------------------------------------------

describe("crypto key registry (dual-read / single-write)", () => {
  it("reads a token written under a PREVIOUS key while writing under the current key", () => {
    const plaintext = "sq0atp-under-old-key";
    const stored = encryptUnder(plaintext, "old", { old: OLD_KEY });
    expect(tokenKeyIdOf(stored)).toBe("old");

    // Rotate: current is "new", but "old" is still in the registry.
    vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv(
      "SQUARE_TOKEN_ENCRYPTION_KEYS",
      JSON.stringify({ old: OLD_KEY, new: NEW_KEY }),
    );

    expect(currentTokenKeyId()).toBe("new");
    // DUAL-READ: the old envelope still decrypts.
    expect(decryptToken(stored)).toBe(plaintext);
    // SINGLE-WRITE: a fresh write goes under the current key id.
    expect(tokenKeyIdOf(encryptToken(plaintext))).toBe("new");
  });

  it("rejects an envelope whose key id is NOT in the registry", () => {
    const stored = encryptUnder("x", "old", { old: OLD_KEY });
    vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv(
      "SQUARE_TOKEN_ENCRYPTION_KEYS",
      JSON.stringify({ new: NEW_KEY }),
    );
    // "old" was retired from the registry — reads must fail loudly, not guess.
    expect(() => decryptToken(stored)).toThrow(
      /Unknown Square token encryption key id: old/,
    );
  });

  it("reads a token under the WRONG key id fails (tag mismatch, not silent)", () => {
    // Encrypt under "old" material, then relabel the id to "new" whose material
    // differs: the GCM tag no longer authenticates.
    const stored = encryptUnder("y", "old", { old: OLD_KEY, new: NEW_KEY });
    const parts = stored.split(":");
    parts[1] = "new";
    vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv(
      "SQUARE_TOKEN_ENCRYPTION_KEYS",
      JSON.stringify({ old: OLD_KEY, new: NEW_KEY }),
    );
    expect(() => decryptToken(parts.join(":"))).toThrow();
  });

  it("reencryptToken re-wraps a previous-key blob under the current key, verified", () => {
    const plaintext = "sq0atp-rotate-me";
    const stored = encryptUnder(plaintext, "old", { old: OLD_KEY });
    vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv(
      "SQUARE_TOKEN_ENCRYPTION_KEYS",
      JSON.stringify({ old: OLD_KEY, new: NEW_KEY }),
    );
    const rotated = reencryptToken(stored);
    expect(tokenKeyIdOf(rotated)).toBe("new");
    expect(decryptToken(rotated)).toBe(plaintext);
  });
});

// --------------------------------------------------------------------------
// In-memory connection store + job context fakes
// --------------------------------------------------------------------------

interface StoreRow extends ConnectionTokenRow {}
interface StoreGanRow extends TransferGanRow {}

function makeStore(seed: StoreRow[], ganSeed: StoreGanRow[] = []) {
  const map = new Map<string, StoreRow>(seed.map((r) => [r.id, { ...r }]));
  const ganMap = new Map<string, StoreGanRow>(
    ganSeed.map((r) => [r.id, { ...r }]),
  );
  const deps: Pick<
    TokenRotationJobDeps,
    | "listConnections"
    | "updateConnectionTokens"
    | "listTransferGans"
    | "updateTransferGan"
  > = {
    listConnections: async (afterId, take) => {
      const sorted = [...map.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      const filtered = afterId ? sorted.filter((r) => r.id > afterId) : sorted;
      return filtered.slice(0, take).map((r) => ({
        id: r.id,
        shop: r.shop,
        accessToken: r.accessToken,
        refreshToken: r.refreshToken,
      }));
    },
    updateConnectionTokens: async (row, next) => {
      const cur = map.get(row.id)!;
      // Guard on the exact old ciphertext, like the real update.
      if (next.access !== null && cur.accessToken !== row.accessToken) return 0;
      if (next.refresh !== null && cur.refreshToken !== row.refreshToken)
        return 0;
      if (next.access !== null) cur.accessToken = next.access;
      if (next.refresh !== null) cur.refreshToken = next.refresh;
      return 1;
    },
    listTransferGans: async (afterId, take) => {
      const sorted = [...ganMap.values()].sort((a, b) =>
        a.id < b.id ? -1 : 1,
      );
      const filtered = afterId
        ? sorted.filter((row) => row.id > afterId)
        : sorted;
      return filtered.slice(0, take).map((row) => ({ ...row }));
    },
    updateTransferGan: async (row, next) => {
      const current = ganMap.get(row.id)!;
      if (current.squareGanEncrypted !== row.squareGanEncrypted) return 0;
      current.squareGanEncrypted = next;
      return 1;
    },
  };
  return { map, ganMap, deps };
}

/** A SyncJob context whose reportProgress persists into a shared job object and
 *  can simulate a stolen lease after `holdCalls` successful progress writes. */
function makeContext(
  job: {
    progressDone: number;
    progressCursor: string | null;
    progressMessage?: string | null;
  },
  holdCalls = Infinity,
) {
  let calls = 0;
  const leasedJob = {
    id: "rot-job",
    shop: TOKEN_ROTATION_SHOP,
    type: ROTATE_SQUARE_TOKENS_JOB,
    attempts: 1,
    ...job,
  } as unknown as LeasedSyncJob;
  const context: SyncJobContext = {
    job: leasedJob,
    db: {} as never,
    reportProgress: async (u) => {
      calls += 1;
      const held = calls <= holdCalls;
      if (held) {
        if (u.done !== undefined) job.progressDone = u.done;
        if (u.cursor !== undefined) job.progressCursor = u.cursor;
        if (u.message !== undefined) job.progressMessage = u.message;
      }
      return held;
    },
    recordLinkResults: async () => {},
    alreadyRecordedLinkIds: async () => new Set<string>(),
    log: () => {},
  };
  return { context, job: leasedJob };
}

function pinNewKey() {
  vi.stubEnv("SQUARE_TOKEN_ENCRYPTION_KEY_ID", "new");
  vi.stubEnv(
    "SQUARE_TOKEN_ENCRYPTION_KEYS",
    JSON.stringify({ old: OLD_KEY, new: NEW_KEY }),
  );
}

// --------------------------------------------------------------------------
// Rotation handler
// --------------------------------------------------------------------------

describe("runTokenRotationJob", () => {
  it("rotates encrypted transfer GANs and includes them in the retirement gate", async () => {
    const gan = encryptUnder("7782731234567890", "old", { old: OLD_KEY });
    const { ganMap, deps } = makeStore(
      [],
      [
        {
          id: "transfer-a",
          shop: "s1",
          squareGanEncrypted: gan,
        },
      ],
    );
    pinNewKey();

    const { context } = makeContext({ progressDone: 0, progressCursor: null });
    await runTokenRotationJob(context, deps);

    const rotated = ganMap.get("transfer-a")!.squareGanEncrypted;
    expect(tokenKeyIdOf(rotated)).toBe("new");
    expect(decryptToken(rotated)).toBe("7782731234567890");
    const gate = await verifyTokensUnderKey("new", {} as never, deps);
    expect(gate).toMatchObject({
      total: 1,
      underTarget: 1,
      remaining: 0,
      complete: true,
    });
  });

  it("re-encrypts legacy, previous-key, and mixed rows onto the current key, preserving plaintext", async () => {
    // Plant rows BEFORE pinning the new key.
    const seed: StoreRow[] = [
      {
        id: "a",
        shop: "s1",
        accessToken: legacyEnvelope("access-legacy"),
        refreshToken: encryptUnder("refresh-old", "old", { old: OLD_KEY }),
      },
      {
        id: "b",
        shop: "s2",
        accessToken: encryptUnder("access-old", "old", { old: OLD_KEY }),
        refreshToken: legacyEnvelope("refresh-legacy"),
      },
    ];
    const { map, deps } = makeStore(seed);
    pinNewKey();

    const { context } = makeContext({ progressDone: 0, progressCursor: null });
    await runTokenRotationJob(context, deps);

    for (const [, row] of map) {
      expect(tokenKeyIdOf(row.accessToken)).toBe("new");
      expect(tokenKeyIdOf(row.refreshToken)).toBe("new");
    }
    expect(decryptToken(map.get("a")!.accessToken)).toBe("access-legacy");
    expect(decryptToken(map.get("a")!.refreshToken)).toBe("refresh-old");
    expect(decryptToken(map.get("b")!.accessToken)).toBe("access-old");
    expect(decryptToken(map.get("b")!.refreshToken)).toBe("refresh-legacy");

    const gate = await verifyTokensUnderKey("new", {} as never, deps);
    expect(gate).toMatchObject({
      total: 2,
      underTarget: 2,
      remaining: 0,
      complete: true,
    });
  });

  it("SKIPS rows already under the current key (no re-write)", async () => {
    pinNewKey();
    const seed: StoreRow[] = [
      {
        id: "a",
        shop: "s1",
        accessToken: encryptToken("already-new-access"),
        refreshToken: encryptToken("already-new-refresh"),
      },
    ];
    const { map, deps } = makeStore(seed);
    const before = { ...map.get("a")! };

    const updateSpy = vi.fn(deps.updateConnectionTokens!);
    const { context } = makeContext({ progressDone: 0, progressCursor: null });
    await runTokenRotationJob(context, {
      ...deps,
      updateConnectionTokens: updateSpy,
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(map.get("a")!.accessToken).toBe(before.accessToken);
    expect(map.get("a")!.refreshToken).toBe(before.refreshToken);
  });

  it("RESUMES from the persisted cursor after a mid-sweep lease loss", async () => {
    const seed: StoreRow[] = ["a", "b", "c", "d"].map((id) => ({
      id,
      shop: `s-${id}`,
      accessToken: encryptUnder(`access-${id}`, "old", { old: OLD_KEY }),
      refreshToken: encryptUnder(`refresh-${id}`, "old", { old: OLD_KEY }),
    }));
    const { map, deps } = makeStore(seed);
    pinNewKey();

    // batchSize 1 so we process one row per list; lose the lease after 2 held
    // progress writes (initial message write is call 1, so rows a then b lost).
    const jobState = { progressDone: 0, progressCursor: null as string | null };
    const first = makeContext(jobState, 2);
    await runTokenRotationJob(first.context, { ...deps, batchSize: 1 });

    // Only "a" was persisted as done before the lease loss on "b".
    expect(jobState.progressCursor).toBe("a");
    expect(jobState.progressDone).toBe(1);
    expect(tokenKeyIdOf(map.get("a")!.accessToken)).toBe("new");

    // A successor resumes with the SAME persisted job state, lease intact.
    const second = makeContext(jobState, Infinity);
    await runTokenRotationJob(second.context, { ...deps, batchSize: 1 });

    for (const [, row] of map) {
      expect(tokenKeyIdOf(row.accessToken)).toBe("new");
      expect(tokenKeyIdOf(row.refreshToken)).toBe("new");
    }
    const gate = await verifyTokensUnderKey("new", {} as never, deps);
    expect(gate.remaining).toBe(0);
  });

  it("throws (does not persist) when a token is tampered / undecryptable", async () => {
    const good = encryptUnder("good", "old", { old: OLD_KEY });
    // Flip a ciphertext byte so the GCM tag check fails on decrypt.
    const parts = good.split(":");
    const ct = Buffer.from(parts[4], "base64");
    ct[0] ^= 0xff;
    parts[4] = ct.toString("base64");
    const tampered = parts.join(":");

    const { map, deps } = makeStore([
      { id: "a", shop: "s1", accessToken: tampered, refreshToken: good },
    ]);
    // Now rotate onto "new" so the old-key rows are actually re-encrypted.
    pinNewKey();
    const before = { ...map.get("a")! };

    const { context } = makeContext({ progressDone: 0, progressCursor: null });
    await expect(runTokenRotationJob(context, deps)).rejects.toThrow();
    // The row was left untouched — no half-written blob.
    expect(map.get("a")!.accessToken).toBe(before.accessToken);
  });
});

describe("verifyTokensUnderKey (old-key retirement gate)", () => {
  it("reports remaining > 0 while any token is still on a previous key", async () => {
    const seed: StoreRow[] = [
      {
        id: "a",
        shop: "s1",
        accessToken: encryptUnder("a", "old", { old: OLD_KEY }),
        refreshToken: encryptUnder("a", "old", { old: OLD_KEY }),
      },
    ];
    const { deps } = makeStore(seed);
    pinNewKey();
    const gate = await verifyTokensUnderKey("new", {} as never, deps);
    expect(gate).toMatchObject({
      total: 1,
      underTarget: 0,
      remaining: 1,
      complete: false,
    });
  });
});
