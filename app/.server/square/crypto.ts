import crypto from "node:crypto";

import {
  createTokenCipher,
  isVersionedEnvelope,
  IV_BYTES,
  TAG_BYTES,
} from "../token-envelope";

// Square tokens are encrypted at rest with AES-256-GCM (authenticated).
//
// The envelope format, the id -> key-material registry, and the dual-read /
// single-write rotation model all live in ../token-envelope.ts, which Shopify
// session tokens share. This module is the SQUARE binding of that machinery: it
// fixes the env-var prefix and adds the one thing only Square has: the
// pre-versioning legacy blob.
//
// Versioned envelope (current write format):
//   "v1:<keyId>:<base64(iv[12])>:<base64(tag[16])>:<base64(ciphertext)>"
//
// Legacy envelope (read-only, pre-versioning):
//   base64(iv[12] | authTag[16] | ciphertext)
// Still decryptable during migration; detected by the absence of the "vN:"
// prefix (base64 alphabet never contains ":"). Encrypted with the legacy key
// material — see decryptLegacy.
//
// KEY REGISTRY — supplied entirely via env, never committed:
//   SQUARE_TOKEN_ENCRYPTION_KEY_ID
//       Id of the CURRENT key. New envelopes are written under it. Default
//       "default" (the id used before rotation existed).
//   SQUARE_TOKEN_ENCRYPTION_KEY
//       64 hex chars (32 bytes). The single-key config that predates rotation.
//       Registered as the material for the current key id when the JSON map
//       below does not already carry that id, so an unrotated deployment keeps
//       working with no new vars. Also the default legacy-blob key.
//   SQUARE_TOKEN_ENCRYPTION_KEYS  (optional)
//       JSON object { "<keyId>": "<64-hex>" } of ALL keys that must remain
//       readable — the current key plus every previous key whose ciphertext has
//       not yet been re-encrypted. During a rotation this holds BOTH the new
//       current key and the outgoing key; the outgoing entry is removed only
//       AFTER the rotation job has verified every row (see token-rotation-job).
//   SQUARE_TOKEN_ENCRYPTION_LEGACY_KEY_ID  (optional)
//       Registry id whose material decrypts pre-versioning legacy blobs. When
//       unset, legacy blobs are decrypted with SQUARE_TOKEN_ENCRYPTION_KEY (the
//       key they were originally written under).

const cipher = createTokenCipher({
  envPrefix: "SQUARE_TOKEN_ENCRYPTION",
  label: "Square token",
});

/** The material that decrypts pre-versioning legacy blobs. */
function legacyKey(): Buffer {
  const legacyId = process.env.SQUARE_TOKEN_ENCRYPTION_LEGACY_KEY_ID?.trim();
  if (legacyId) {
    return cipher.keyForId(legacyId);
  }
  const key = cipher.singleKey();
  if (!key) {
    throw new Error(
      "Cannot decrypt a legacy Square token envelope: set SQUARE_TOKEN_ENCRYPTION_KEY or SQUARE_TOKEN_ENCRYPTION_LEGACY_KEY_ID",
    );
  }
  return key;
}

/** The key id NEW envelopes are written under. */
export function currentTokenKeyId(): string {
  return cipher.currentKeyId();
}

/** The key id an envelope was written under, or null for a legacy blob. Lets a
 *  rotation skip rows already at the current key without decrypting them. */
export function tokenKeyIdOf(stored: string): string | null {
  return cipher.keyIdOf(stored);
}

export function encryptToken(plaintext: string): string {
  return cipher.encrypt(plaintext);
}

function decryptLegacy(stored: string): string {
  const data = Buffer.from(stored, "base64");
  const iv = data.subarray(0, IV_BYTES);
  const authTag = data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = data.subarray(IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", legacyKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

export function decryptToken(stored: string): string {
  if (isVersionedEnvelope(stored)) {
    return cipher.decryptVersioned(stored);
  }
  return decryptLegacy(stored);
}

/**
 * Re-wrap a stored token under the CURRENT key, verifying the round trip: the
 * legacy/previous ciphertext is decrypted (dual-read), re-encrypted under the
 * current key, and the fresh envelope is decrypted again and asserted equal to
 * the original plaintext BEFORE it is returned. A caller that persists the
 * result therefore never writes a blob it has not proven decryptable — the
 * verify-before-and-after the rotation job requires. Throws on any mismatch.
 */
export function reencryptToken(stored: string): string {
  const plaintext = decryptToken(stored);
  const rewrapped = encryptToken(plaintext);
  if (decryptToken(rewrapped) !== plaintext) {
    throw new Error("Re-encrypted Square token failed verification round trip");
  }
  return rewrapped;
}
