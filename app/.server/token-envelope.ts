import crypto from "node:crypto";

// The versioned AES-256-GCM envelope and the env-driven key registry, shared by
// every credential Quadru encrypts at rest. Square OAuth tokens
// (app/.server/square/crypto.ts) were the first caller; Shopify session tokens
// (app/.server/shopify/session-crypto.ts) are the second. Extracted rather than
// copied so a fix to the registry parsing, the envelope format, or the rotation
// semantics lands in ONE place for both.
//
// Envelope (current write format):
//   "v1:<keyId>:<base64(iv[12])>:<base64(tag[16])>:<base64(ciphertext)>"
// The version + key id prefix let us select the DECRYPTION key by id, which is
// what makes DUAL-READ / SINGLE-WRITE key rotation possible: new writes always
// use the CURRENT key id, while reads accept the current AND any previously
// active key still present in the registry, keyed by the envelope's own key id.
// The GCM auth tag still authenticates the ciphertext regardless of which key id
// it was written under.
//
// Anything WITHOUT the "vN:" prefix is not ours to interpret here (base64 never
// contains ":"). Each caller decides what a non-envelope value means (a
// pre-versioning legacy blob for Square, a not-yet-encrypted plaintext token for
// Shopify sessions), so this module exposes the test (isVersionedEnvelope) and
// leaves the fallback to them.
//
// KEY REGISTRY. Supplied entirely via env under a per-caller prefix, never
// committed. For prefix `X`:
//   X_KEY        64 hex chars (32 bytes). The single-key config; registered as
//                the material for the current key id when the JSON map below
//                does not already carry that id, so an unrotated deployment
//                keeps working with no extra vars.
//   X_KEY_ID     Id of the CURRENT key. New envelopes are written under it.
//                Defaults to "default" (the id used before rotation existed).
//   X_KEYS       Optional JSON object { "<keyId>": "<64-hex>" } of ALL keys that
//                must remain readable: the current key plus every previous key
//                whose ciphertext has not yet been re-encrypted.

const ENVELOPE_VERSION = "v1";
const VERSIONED_PREFIX = /^v\d+:/;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** True when `stored` carries the versioned envelope prefix this module writes. */
export function isVersionedEnvelope(stored: string): boolean {
  return VERSIONED_PREFIX.test(stored);
}

/** Parse a 32-byte key from a 64-hex string, failing loudly on anything else so
 *  a misconfigured key never silently degrades to a short/derived key. */
function parseKeyMaterial(hex: string, label: string): Buffer {
  if (typeof hex !== "string" || hex.length !== KEY_BYTES * 2) {
    throw new Error(`${label} must be 64 hex chars (openssl rand -hex 32)`);
  }
  const key = Buffer.from(hex, "hex");
  if (key.length !== KEY_BYTES) {
    throw new Error(`${label} must be 64 hex chars (openssl rand -hex 32)`);
  }
  return key;
}

export interface TokenCipherConfig {
  /** Env var prefix; the registry reads `${envPrefix}_KEY`, `_KEY_ID`, `_KEYS`. */
  envPrefix: string;
  /** Human-readable subject used in error messages, e.g. "Square token". */
  label: string;
}

export interface TokenCipher {
  /** The key id NEW envelopes are written under. */
  currentKeyId(): string;
  /** Resolve a key id to its 32-byte material. Throws on an unknown id. */
  keyForId(keyId: string): Buffer;
  /** The single-key env var's material, if present and valid. */
  singleKey(): Buffer | null;
  /** Whether ANY key is configured. Never throws on an empty registry, so a
   *  caller can decide what "unconfigured" means instead of crashing. */
  hasKeys(): boolean;
  /** Wrap plaintext under the current key id. */
  encrypt(plaintext: string): string;
  /** Unwrap a versioned envelope. Throws on tamper, malformation, or an
   *  unknown/retired key id. It never returns a value it could not authenticate. */
  decryptVersioned(stored: string): string;
  /** The key id an envelope was written under, or null when `stored` is not a
   *  versioned envelope. Lets a rotation skip rows already at the current key
   *  without decrypting them. */
  keyIdOf(stored: string): string | null;
}

/**
 * Build a cipher bound to one env-var prefix. Env is read per call (never
 * cached at import time) so a process that has its key material injected late,
 * and a test that stubs the vars, both see the current registry.
 */
export function createTokenCipher(config: TokenCipherConfig): TokenCipher {
  const { envPrefix, label } = config;
  const KEY_VAR = `${envPrefix}_KEY`;
  const KEY_ID_VAR = `${envPrefix}_KEY_ID`;
  const KEYS_VAR = `${envPrefix}_KEYS`;

  function singleKey(): Buffer | null {
    const hex = process.env[KEY_VAR];
    if (!hex) return null;
    return parseKeyMaterial(hex, KEY_VAR);
  }

  function currentKeyId(): string {
    return process.env[KEY_ID_VAR]?.trim() || "default";
  }

  function readRegistry(): Map<string, Buffer> {
    const registry = new Map<string, Buffer>();

    const raw = process.env[KEYS_VAR]?.trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`${KEYS_VAR} must be a JSON object of { keyId: 64-hex }`);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${KEYS_VAR} must be a JSON object of { keyId: 64-hex }`);
      }
      for (const [keyId, hex] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof hex !== "string") {
          throw new Error(`${KEYS_VAR} entry ${keyId} must be a 64-hex string`);
        }
        registry.set(keyId, parseKeyMaterial(hex, `${KEYS_VAR}[${keyId}]`));
      }
    }

    const current = currentKeyId();
    if (!registry.has(current)) {
      const key = singleKey();
      if (key) registry.set(current, key);
    }

    return registry;
  }

  function keyRegistry(): Map<string, Buffer> {
    const registry = readRegistry();
    if (registry.size === 0) {
      throw new Error(
        `No ${label} encryption key configured: set ${KEY_VAR} or ${KEYS_VAR}`,
      );
    }
    return registry;
  }

  function keyForId(keyId: string): Buffer {
    const key = keyRegistry().get(keyId);
    if (!key) {
      // Rejected rather than guessed: a token written under a retired/foreign
      // key id must fail loudly instead of silently decrypting with the wrong
      // key (which GCM would reject anyway, with a far less useful message).
      throw new Error(`Unknown ${label} encryption key id: ${keyId}`);
    }
    return key;
  }

  function keyIdOf(stored: string): string | null {
    if (!isVersionedEnvelope(stored)) return null;
    const parts = stored.split(":");
    if (parts.length !== 5) {
      throw new Error("Malformed versioned token envelope");
    }
    return parts[1];
  }

  function encrypt(plaintext: string): string {
    const keyId = currentKeyId();
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", keyForId(keyId), iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_VERSION,
      keyId,
      iv.toString("base64"),
      tag.toString("base64"),
      ciphertext.toString("base64"),
    ].join(":");
  }

  function decryptVersioned(stored: string): string {
    const parts = stored.split(":");
    if (parts.length !== 5) {
      throw new Error("Malformed versioned token envelope");
    }
    const [, keyId, ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    const ciphertext = Buffer.from(ctB64, "base64");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new Error("Malformed versioned token envelope");
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyForId(keyId), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  }

  return {
    currentKeyId,
    keyForId,
    singleKey,
    hasKeys: () => readRegistry().size > 0,
    encrypt,
    decryptVersioned,
    keyIdOf,
  };
}
