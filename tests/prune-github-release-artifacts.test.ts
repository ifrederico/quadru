import { describe, expect, it, vi } from "vitest";

import {
  groupReleaseArtifacts,
  partitionReleaseArtifacts,
  pruneReleaseArtifacts,
  releaseShaFromArtifactName,
} from "../scripts/prune-github-release-artifacts.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

function artifact({
  id,
  name,
  createdAt,
  runId,
  expired = false,
  headBranch = "main",
}: {
  id: number;
  name: string;
  createdAt: string;
  runId: number;
  expired?: boolean;
  headBranch?: string;
}) {
  return {
    id,
    name,
    created_at: createdAt,
    expired,
    workflow_run: { id: runId, head_branch: headBranch },
  };
}

/** A complete release set: the bundle and its signature, same run. */
function releaseSet({
  sha,
  ids,
  createdAt,
  runId,
}: {
  sha: string;
  ids: [number, number];
  createdAt: string;
  runId: number;
}) {
  return [
    artifact({ id: ids[0], name: `quadru-release-${sha}`, createdAt, runId }),
    artifact({
      id: ids[1],
      name: `quadru-release-sig-${sha}`,
      createdAt,
      runId,
    }),
  ];
}

describe("release artifact grouping", () => {
  it("groups a release bundle and signature by commit", () => {
    expect(releaseShaFromArtifactName(`quadru-release-${SHA_A}`)).toBe(SHA_A);
    expect(releaseShaFromArtifactName(`quadru-release-sig-${SHA_A}`)).toBe(
      SHA_A,
    );
    expect(releaseShaFromArtifactName("dead-code-reports")).toBeNull();

    const groups = groupReleaseArtifacts([
      artifact({
        id: 1,
        name: `quadru-release-${SHA_A}`,
        createdAt: "2026-08-02T12:00:00Z",
        runId: 10,
      }),
      artifact({
        id: 2,
        name: `quadru-release-sig-${SHA_A}`,
        createdAt: "2026-08-02T12:01:00Z",
        runId: 10,
      }),
      artifact({
        id: 3,
        name: "dead-code-reports",
        createdAt: "2026-08-02T13:00:00Z",
        runId: 11,
      }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].sha).toBe(SHA_A);
    expect(
      groups[0].artifacts.map((entry: { id: number }) => entry.id),
    ).toEqual([2, 1]);
  });

  it("keeps the two newest releases and ignores expired artifacts", () => {
    const result = partitionReleaseArtifacts(
      [
        ...releaseSet({
          sha: SHA_A,
          ids: [1, 11],
          createdAt: "2026-08-04T00:00:00Z",
          runId: 1,
        }),
        ...releaseSet({
          sha: SHA_B,
          ids: [2, 12],
          createdAt: "2026-08-03T00:00:00Z",
          runId: 2,
        }),
        ...releaseSet({
          sha: SHA_C,
          ids: [3, 13],
          createdAt: "2026-08-02T00:00:00Z",
          runId: 3,
        }),
        artifact({
          id: 4,
          name: `quadru-release-${SHA_D}`,
          createdAt: "2026-08-05T00:00:00Z",
          runId: 4,
          expired: true,
        }),
      ],
      2,
    );

    expect(result.kept.map(({ sha }) => sha)).toEqual([SHA_A, SHA_B]);
    expect(result.candidates.map(({ sha }) => sha)).toEqual([SHA_C]);
  });

  it("never counts an unsigned PR build as a release — kept OR deletable", () => {
    // Deploy's pull_request runs upload an UNSIGNED quadru-release-<sha>
    // with a deliberate 7-day retention the cutover runbook depends on. If
    // these occupied keep slots, three PR builds would push real signed
    // releases into deletion; if they were candidates, this script would
    // delete them hours after upload.
    const result = partitionReleaseArtifacts(
      [
        // Three newer PR builds: unsigned, feature branch.
        artifact({
          id: 1,
          name: `quadru-release-${SHA_A}`,
          createdAt: "2026-08-06T00:00:00Z",
          runId: 1,
          headBranch: "feature/pr-build",
        }),
        artifact({
          id: 2,
          name: `quadru-release-${SHA_B}`,
          createdAt: "2026-08-05T12:00:00Z",
          runId: 2,
          headBranch: "feature/pr-build",
        }),
        // Unsigned MAIN bundle (a sign job that failed): still not a set.
        artifact({
          id: 3,
          name: `quadru-release-${SHA_C}`,
          createdAt: "2026-08-05T00:00:00Z",
          runId: 3,
        }),
        // The only real (signed, main) release, older than all of the above.
        ...releaseSet({
          sha: SHA_D,
          ids: [4, 14],
          createdAt: "2026-08-01T00:00:00Z",
          runId: 4,
        }),
      ],
      2,
    );

    expect(result.kept.map(({ sha }) => sha)).toEqual([SHA_D]);
    expect(result.candidates).toEqual([]);
  });
});

describe("release artifact pruning", () => {
  it("deletes completed old releases and preserves active runs", async () => {
    const artifacts = [
      ...releaseSet({
        sha: SHA_A,
        ids: [1, 11],
        createdAt: "2026-08-04T00:00:00Z",
        runId: 1,
      }),
      ...releaseSet({
        sha: SHA_B,
        ids: [2, 12],
        createdAt: "2026-08-03T00:00:00Z",
        runId: 2,
      }),
      artifact({
        id: 3,
        name: `quadru-release-${SHA_C}`,
        createdAt: "2026-08-02T00:00:00Z",
        runId: 3,
      }),
      artifact({
        id: 4,
        name: `quadru-release-sig-${SHA_C}`,
        createdAt: "2026-08-02T00:01:00Z",
        runId: 3,
      }),
      ...releaseSet({
        sha: SHA_D,
        ids: [5, 15],
        createdAt: "2026-08-01T00:00:00Z",
        runId: 4,
      }),
      // A fresh unsigned PR build must survive every prune untouched.
      artifact({
        id: 9,
        name: `quadru-release-${"e".repeat(40)}`,
        createdAt: "2026-08-05T00:00:00Z",
        runId: 9,
        headBranch: "feature/pr-build",
      }),
    ];
    const deleteArtifact = vi.fn().mockResolvedValue(undefined);

    const result = await pruneReleaseArtifacts({
      artifacts,
      keepCount: 2,
      getRunStatus: vi.fn(async (runId: number) =>
        runId === 4 ? "in_progress" : "completed",
      ),
      deleteArtifact,
    });

    expect(result.kept).toEqual([SHA_A, SHA_B]);
    expect(result.deleted).toEqual([4, 3]);
    expect(result.skipped).toEqual([SHA_D]);
    expect(deleteArtifact.mock.calls).toEqual([[4], [3]]);
  });
});
