import { pathToFileURL } from "node:url";

const API_VERSION = "2026-03-10";
const RELEASE_NAME = /^quadru-release-(?:sig-)?([0-9a-f]{40})$/;

export function releaseShaFromArtifactName(name) {
  if (typeof name !== "string") return null;
  return RELEASE_NAME.exec(name)?.[1] ?? null;
}

function createdAtMillis(artifact) {
  const value = Date.parse(artifact?.created_at ?? "");
  return Number.isFinite(value) ? value : 0;
}

// Only a COMPLETE, MAIN-BRANCH release set — the bundle AND its signature —
// counts as a release here, whether kept or deleted. Deploy's pull_request
// runs upload an unsigned quadru-release-<sha> with a deliberate 7-day
// retention (the cutover runbook downloads it by hand); an unsigned or
// non-main artifact must neither occupy a keep slot (which would push real
// signed releases into deletion) nor ever be deleted by this script.
export function groupReleaseArtifacts(artifacts) {
  const bySha = new Map();

  for (const artifact of artifacts) {
    if (artifact?.expired === true) continue;

    const sha = releaseShaFromArtifactName(artifact?.name);
    if (sha === null) continue;

    // The artifact list API reports the uploading run's branch; anything
    // not built from main is not a release. A missing field stays a
    // candidate only if the signature requirement below also passes.
    const headBranch = artifact?.workflow_run?.head_branch;
    if (typeof headBranch === "string" && headBranch !== "main") continue;

    const group = bySha.get(sha) ?? { artifacts: [], hasSignature: false };
    group.artifacts.push(artifact);
    if (/^quadru-release-sig-/.test(artifact.name)) group.hasSignature = true;
    bySha.set(sha, group);
  }

  return [...bySha.entries()]
    .filter(([, group]) => group.hasSignature)
    .map(([sha, group]) => ({
      sha,
      artifacts: group.artifacts.sort(
        (left, right) => createdAtMillis(right) - createdAtMillis(left),
      ),
      createdAt: Math.max(...group.artifacts.map(createdAtMillis)),
    }))
    .sort(
      (left, right) =>
        right.createdAt - left.createdAt || left.sha.localeCompare(right.sha),
    );
}

export function partitionReleaseArtifacts(artifacts, keepCount = 2) {
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new Error("KEEP_RELEASES must be a positive integer.");
  }

  const releases = groupReleaseArtifacts(artifacts);
  return {
    kept: releases.slice(0, keepCount),
    candidates: releases.slice(keepCount),
  };
}

export async function pruneReleaseArtifacts({
  artifacts,
  keepCount = 2,
  getRunStatus,
  deleteArtifact,
}) {
  const { kept, candidates } = partitionReleaseArtifacts(artifacts, keepCount);
  const runStatus = new Map();
  const deleted = [];
  const skipped = [];

  for (const release of candidates) {
    const runIds = [
      ...new Set(
        release.artifacts
          .map((artifact) => artifact?.workflow_run?.id)
          .filter((id) => Number.isInteger(id)),
      ),
    ];

    const hasMissingRun = runIds.length === 0;
    let hasActiveRun = false;

    for (const runId of runIds) {
      if (!runStatus.has(runId)) {
        runStatus.set(runId, await getRunStatus(runId));
      }
      if (runStatus.get(runId) !== "completed") hasActiveRun = true;
    }

    if (hasMissingRun || hasActiveRun) {
      skipped.push(release.sha);
      continue;
    }

    for (const artifact of release.artifacts) {
      await deleteArtifact(artifact.id);
      deleted.push(artifact.id);
    }
  }

  return {
    kept: kept.map((release) => release.sha),
    deleted,
    skipped,
  };
}

function githubClient({
  token,
  repository,
  apiUrl = "https://api.github.com",
}) {
  const [owner, repo, ...extra] = repository.split("/");
  if (!owner || !repo || extra.length > 0) {
    throw new Error("GITHUB_REPOSITORY must have the owner/repository format.");
  }
  if (!token) throw new Error("GITHUB_TOKEN is required.");

  const repositoryPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const response = await fetch(`${apiUrl}${repositoryPath}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "quadru-release-artifact-pruner",
        "X-GitHub-Api-Version": API_VERSION,
      },
    });

    if (options.ignoreNotFound && response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `GitHub API ${method} ${path} returned ${response.status}.`,
      );
    }
    if (response.status === 204) return null;
    return response.json();
  }

  return {
    async listArtifacts() {
      const artifacts = [];
      let page = 1;

      while (true) {
        const result = await request(
          `/actions/artifacts?per_page=100&page=${page}`,
        );
        if (!Array.isArray(result?.artifacts)) {
          throw new Error("GitHub returned an invalid artifact list.");
        }
        artifacts.push(...result.artifacts);
        if (result.artifacts.length < 100) return artifacts;
        page += 1;
      }
    },

    async getRunStatus(runId) {
      const run = await request(`/actions/runs/${runId}`);
      return run?.status ?? null;
    },

    async deleteArtifact(artifactId) {
      await request(`/actions/artifacts/${artifactId}`, {
        method: "DELETE",
        ignoreNotFound: true,
      });
    },
  };
}

function keepCountFrom(value) {
  const keepCount = Number.parseInt(value ?? "2", 10);
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new Error("KEEP_RELEASES must be a positive integer.");
  }
  return keepCount;
}

async function main() {
  const client = githubClient({
    token: process.env.GITHUB_TOKEN,
    repository: process.env.GITHUB_REPOSITORY ?? "",
    apiUrl: process.env.GITHUB_API_URL,
  });
  const keepCount = keepCountFrom(process.env.KEEP_RELEASES);
  const artifacts = await client.listArtifacts();
  const result = await pruneReleaseArtifacts({
    artifacts,
    keepCount,
    getRunStatus: (runId) => client.getRunStatus(runId),
    deleteArtifact: (artifactId) => client.deleteArtifact(artifactId),
  });

  console.log(
    JSON.stringify({
      event: "release-artifact-prune",
      keepCount,
      keptReleases: result.kept.length,
      deletedArtifacts: result.deleted.length,
      skippedActiveReleases: result.skipped.length,
    }),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
