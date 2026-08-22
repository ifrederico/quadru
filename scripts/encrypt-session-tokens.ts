/* Shopify session token encryption backfill CLI.
 *
 * Brings every row of the Session table onto the CURRENT session encryption key
 * (plaintext tokens written before encryption shipped, and envelopes left under
 * a previous key after a rotation), then VERIFIES the result by decrypting every
 * row back. Both halves are idempotent and safe to re-run; rows already current
 * are skipped without a write.
 *
 * Running it is optional: the app re-encrypts each session on its next store
 * (install, re-auth, offline-token refresh) anyway. Run it when you want the
 * plaintext gone now, or proof that it is, which is also the gate for dropping a
 * retired key from SHOPIFY_SESSION_ENCRYPTION_KEYS.
 *
 * The environment must be supplied explicitly by the operator; this script does
 * NOT auto-load a .env, so it can't silently connect to production:
 *
 *   set -a; . /opt/quadruapp/.env; set +a
 *   npx tsx scripts/encrypt-session-tokens.ts
 *
 * Exit code: 0 when the sweep completed and every row verified under the current
 * key, 1 when the environment is incomplete or the sweep failed, 2 when it ran
 * but rows remain unverified (fail closed: do not retire a key on a 2).
 */
import {
  backfillSessionTokenEncryption,
  verifySessionTokensUnderKey,
} from "../app/.server/shopify/session-token-backfill";
import { currentSessionKeyId } from "../app/.server/shopify/session-crypto";
import prisma from "../app/db.server";

async function main(): Promise<number> {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required; export the environment first.");
    return 1;
  }
  if (
    !process.env.SHOPIFY_SESSION_ENCRYPTION_KEY &&
    !process.env.SHOPIFY_SESSION_ENCRYPTION_KEYS
  ) {
    console.error(
      "No session encryption key: set SHOPIFY_SESSION_ENCRYPTION_KEY (openssl rand -hex 32).",
    );
    return 1;
  }

  const keyId = currentSessionKeyId();
  console.error(`Re-encrypting Shopify session tokens under key "${keyId}"…`);

  const result = await backfillSessionTokenEncryption();
  const verification = await verifySessionTokensUnderKey(keyId);

  console.log(
    JSON.stringify(
      {
        targetKeyId: result.targetKeyId,
        scanned: result.scanned,
        encrypted: result.encrypted,
        alreadyCurrent: result.alreadyCurrent,
        // Raced rows were stored by a live request mid-sweep, so they are
        // already current; the verification below is what proves it.
        raced: result.raced,
        verified: verification.underTarget,
        remaining: verification.remaining,
        complete: verification.complete,
      },
      null,
      2,
    ),
  );

  return verification.complete ? 0 : 2;
}

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
