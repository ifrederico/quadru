/**
 * Operator surface for Square token-key rotation.
 *
 * WHERE THIS RUNS: from a repo checkout at the DEPLOYED sha — the production
 * artifact in /opt/quadruapp/current ships neither this script nor tsx. On the
 * host that means the checkout at /opt/quadruapp, updated first (see "Operator
 * TS scripts" in docs/deployment.md), with the production env loaded the same
 * way encrypt-session-tokens.ts documents:
 *
 *   set -a; . /opt/quadruapp/.env; set +a
 *   npx tsx scripts/rotate-square-token-key.ts status
 *   npx tsx scripts/rotate-square-token-key.ts enqueue
 *   npx tsx scripts/rotate-square-token-key.ts verify
 *
 * At most one rotation runs at a time: `enqueue` while one is active returns
 * the running job (`isDuplicate: true`) instead of starting a second sweep. A
 * dead-lettered rotation surfaces through `status` (exit 2) and — after the
 * underlying cause is fixed — is re-enqueueable with `enqueue`, because a
 * terminal row frees the admission slot rather than pinning its identity.
 *
 * Output is JSON and never includes key material or token ciphertext.
 */

import prisma from "../app/db.server";
import { currentTokenKeyId } from "../app/.server/square/crypto";
import {
  enqueueTokenRotationJob,
  getTokenRotationProgress,
  verifyTokensUnderKey,
} from "../app/.server/square/token-rotation-job";

type Command = "status" | "enqueue" | "verify";

function commandFromArg(raw: string | undefined): Command {
  const command = raw ?? "status";
  if (command !== "status" && command !== "enqueue" && command !== "verify") {
    throw new Error(
      `Unknown command "${command}". Use status, enqueue, or verify.`,
    );
  }
  return command;
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is not set. Load the intended app environment explicitly.",
    );
  }

  const command = commandFromArg(process.argv[2]);
  const targetKeyId = currentTokenKeyId();
  const verification = await verifyTokensUnderKey(targetKeyId, prisma);

  if (command === "verify") {
    console.log(JSON.stringify({ command, targetKeyId, verification }));
    process.exitCode = verification.complete ? 0 : 2;
    return;
  }

  if (command === "status") {
    const progress = await getTokenRotationProgress(prisma);
    console.log(
      JSON.stringify({ command, targetKeyId, progress, verification }),
    );
    process.exitCode =
      progress?.status === "DEAD_LETTER" || (progress?.status === "COMPLETED" && !verification.complete)
        ? 2
        : 0;
    return;
  }

  if (verification.complete) {
    console.log(
      JSON.stringify({
        command,
        targetKeyId,
        noOp: true,
        reason: "Every stored token is already verified under the target key.",
        verification,
      }),
    );
    return;
  }

  const result = await enqueueTokenRotationJob({ targetKeyId }, prisma);
  console.log(
    JSON.stringify({
      command,
      targetKeyId,
      jobId: result.job.id,
      status: result.job.status,
      isDuplicate: result.isDuplicate,
      blockedByActive: result.blockedByActive,
      verification,
    }),
  );
}

try {
  await main();
} catch (error) {
  console.error(
    JSON.stringify({
      command: process.argv[2] ?? "status",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
