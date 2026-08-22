import { createTokenCipher, isVersionedEnvelope } from "../token-envelope";

// Shopify session tokens encrypted at rest (AES-256-GCM), the Shopify half of
// what app/.server/square/crypto.ts does for Square. Shopify's own deployment
// guidance is explicit: "apps should encrypt the access tokens in their storage
// to prevent unwanted access to shop data, in case their database is
// compromised." The Session row holds BOTH the offline access token and, since
// expiringOfflineAccessTokens is on, a refresh token, which outlives any single
// access token and is therefore the higher-value credential of the two.
//
// Same envelope, same registry, same dual-read / single-write rotation model as
// Square (../token-envelope.ts), under its own key so the two credentials can be
// rotated independently:
//   SHOPIFY_SESSION_ENCRYPTION_KEY      64 hex chars (openssl rand -hex 32)
//   SHOPIFY_SESSION_ENCRYPTION_KEY_ID   optional; id new envelopes carry
//   SHOPIFY_SESSION_ENCRYPTION_KEYS     optional; { keyId: 64-hex } dual-read map
//
// TWO THINGS DIFFER FROM SQUARE, both because this encryption is being turned on
// over a table that already holds live tokens:
//
// 1. PLAINTEXT PASSES THROUGH ON READ. Every Session row written before this
//    shipped holds a bare "shpat_"/"shpua_" token. A value without the "vN:"
//    prefix is returned verbatim instead of being fed to the cipher, so the
//    deploy does not log every merchant out. Those rows re-encrypt themselves
//    the next time the session is stored (install, re-auth, or token refresh);
//    scripts/encrypt-session-tokens.ts converts the rest on demand rather than
//    waiting. In production this fallback can only ACCEPT an unencrypted token,
//    never produce one: all production writes fail closed or encrypt.
//
// 2. A MISSING KEY IS A PRODUCTION CONFIGURATION ERROR. Production boot,
//    readiness, and the write path all fail closed instead of storing a newly
//    issued credential in plaintext. Development and tests retain the explicit,
//    loudly logged plaintext fallback so a contributor can run without
//    production secrets. Legacy plaintext READS remain supported in every
//    environment so the backfill can migrate existing rows without logging
//    merchants out.

const cipher = createTokenCipher({
  envPrefix: "SHOPIFY_SESSION_ENCRYPTION",
  label: "Shopify session token",
});

/** Whether any key is configured. Throws only if a key IS set but malformed. */
export function isSessionEncryptionConfigured(): boolean {
  return cipher.hasKeys();
}

/** The key id new session envelopes are written under. */
export function currentSessionKeyId(): string {
  return cipher.currentKeyId();
}

/** The key id a stored token was written under, or null when it is still
 *  plaintext. A backfill/rotation sweep uses this to skip rows already current
 *  without decrypting them. */
export function sessionTokenKeyIdOf(stored: string): string | null {
  return cipher.keyIdOf(stored);
}

export interface SessionEncryptionReadiness {
  required: boolean;
  configured: boolean;
  ok: boolean;
}

/**
 * Pure configuration projection for readiness. The cipher itself remains the
 * authority for encryption/decryption; this mirror accepts an env object so a
 * probe test never has to mutate process-global state.
 */
export function sessionEncryptionReadiness(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): SessionEncryptionReadiness {
  const required = env.NODE_ENV === "production";
  // Do not trim key material: the runtime cipher parses the raw env value, so
  // readiness must reject whitespace-padded keys for the same reason writes do.
  const single = env.SHOPIFY_SESSION_ENCRYPTION_KEY;
  const currentKeyId =
    env.SHOPIFY_SESSION_ENCRYPTION_KEY_ID?.trim() || "default";
  const validMaterial = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

  let configured = validMaterial(single);
  const rawRegistry = env.SHOPIFY_SESSION_ENCRYPTION_KEYS?.trim();
  if (rawRegistry) {
    try {
      const parsed = JSON.parse(rawRegistry) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        const entries = Object.entries(parsed as Record<string, unknown>);
        const registryValid = entries.every(([, value]) =>
          validMaterial(value),
        );
        configured =
          registryValid &&
          (validMaterial((parsed as Record<string, unknown>)[currentKeyId]) ||
            validMaterial(single));
      } else {
        configured = false;
      }
    } catch {
      configured = false;
    }
  }

  return { required, configured, ok: !required || configured };
}

function missingProductionKeyError(): Error {
  return new Error(
    "SHOPIFY_SESSION_ENCRYPTION_KEY or a valid SHOPIFY_SESSION_ENCRYPTION_KEYS registry is required in production: refusing to boot or store Shopify session tokens in plaintext.",
  );
}

let warnedMissingKey = false;

function warnMissingKeyOnce(): void {
  if (warnedMissingKey) return;
  warnedMissingKey = true;
  // Structured so the boot refusal and the explicit local/test fallback are
  // identifiable by the same monitoring rule (docs/monitoring.md, L13) rather
  // than by a sentence someone may reword.
  //
  // console.ERROR, matching the `level` on the line. journald takes its priority
  // from the stream, so console.warn would file a line that calls itself an
  // error under a lower priority than it claims — and `journalctl -p err`, the
  // first thing anyone runs on the host, would not show it.
  console.error(
    JSON.stringify({
      type: "config",
      level: "error",
      event: "session-encryption-key-missing",
      message:
        "SHOPIFY_SESSION_ENCRYPTION_KEY is not set. Production refuses to boot or store Shopify session tokens; local/test writes use the explicit UNENCRYPTED fallback. " +
        "Generate one with `openssl rand -hex 32`, set it in the environment, and restart.",
    }),
  );
}

/**
 * One-per-process deployment check, called from shopify.server.ts before the
 * session adapter is constructed. A production process may not start without a
 * valid current key. Local/test environments keep the historical warning-only
 * behavior so development does not require production secret material.
 */
export function assertSessionEncryptionBootConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): void {
  const state = sessionEncryptionReadiness(env);
  if (!state.ok) {
    warnMissingKeyOnce();
    throw missingProductionKeyError();
  }

  // The pure readiness projection validates shape. Let the cipher parse the
  // real process registry too, preserving its precise errors for malformed or
  // unusable key material.
  if (env === process.env && state.configured) {
    isSessionEncryptionConfigured();
  }
  if (!state.configured) warnMissingKeyOnce();
}

/**
 * Wrap a token for storage. Development and tests may explicitly fall back to
 * plaintext with a structured error; production fails closed even if a caller
 * somehow reaches the storage seam without importing shopify.server.ts first.
 */
export function encryptSessionToken(plaintext: string): string {
  if (!isSessionEncryptionConfigured()) {
    if (process.env.NODE_ENV === "production") {
      warnMissingKeyOnce();
      throw missingProductionKeyError();
    }
    warnMissingKeyOnce();
    return plaintext;
  }
  return cipher.encrypt(plaintext);
}

/**
 * Unwrap a stored token. A versioned envelope is decrypted and authenticated:
 * tamper, a malformed envelope, or a key id missing from the registry all throw,
 * because a session whose token cannot be read must fail visibly instead of
 * being handed to the Admin API as garbage. Anything else is a pre-encryption
 * plaintext token and is returned as-is.
 */
export function decryptSessionToken(stored: string): string {
  if (isVersionedEnvelope(stored)) {
    return cipher.decryptVersioned(stored);
  }
  return stored;
}

/**
 * Re-wrap a stored token under the CURRENT key, verifying the round trip before
 * returning: the stored value is read (plaintext or any registry key),
 * re-encrypted, and decrypted again and asserted byte-identical. A caller that
 * persists the result therefore never writes a blob it has not proven
 * decryptable. Throws when no key is configured, because a backfill that quietly
 * rewrote plaintext as plaintext would report success while changing nothing.
 */
export function rewrapSessionToken(stored: string): string {
  if (!isSessionEncryptionConfigured()) {
    throw new Error(
      "Cannot encrypt Shopify session tokens: set SHOPIFY_SESSION_ENCRYPTION_KEY or SHOPIFY_SESSION_ENCRYPTION_KEYS",
    );
  }
  const plaintext = decryptSessionToken(stored);
  const rewrapped = encryptSessionToken(plaintext);
  if (decryptSessionToken(rewrapped) !== plaintext) {
    throw new Error(
      "Re-encrypted Shopify session token failed verification round trip",
    );
  }
  return rewrapped;
}
