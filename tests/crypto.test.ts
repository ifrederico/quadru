import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptToken, encryptToken } from "../app/.server/square/crypto";

// AES-256-GCM token-at-rest encryption (app/.server/square/crypto.ts).
//
// Write format is the versioned envelope:
//   "v1:<keyId>:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>"
// The legacy pre-versioning format (base64(iv | tag | ciphertext)) is still
// readable during migration. No DB/network. The current key id is "default"
// (SQUARE_TOKEN_ENCRYPTION_KEY_ID is unset in the test env).

// Reconstruct a legacy (pre-versioning) envelope with the same key the module
// reads, to prove backward-compatible decryption without a fixture blob.
function buildLegacyEnvelope(plaintext: string): string {
  const key = Buffer.from(process.env.SQUARE_TOKEN_ENCRYPTION_KEY!, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    "base64",
  );
}

describe("encryptToken / decryptToken", () => {
  it("writes a versioned envelope and round-trips it", () => {
    const plaintext = "sq0atp-example-access-token";

    const stored = encryptToken(plaintext);

    // v1:default:iv:tag:ciphertext
    expect(stored).toMatch(/^v1:default:/);
    expect(stored.split(":")).toHaveLength(5);
    expect(decryptToken(stored)).toBe(plaintext);
  });

  it("produces a different ciphertext each time (random IV)", () => {
    const plaintext = "sq0atp-example-access-token";

    const first = encryptToken(plaintext);
    const second = encryptToken(plaintext);

    expect(first).not.toBe(second);
    expect(decryptToken(first)).toBe(plaintext);
    expect(decryptToken(second)).toBe(plaintext);
  });

  it("reads a legacy (pre-versioning) envelope", () => {
    const plaintext = "sq0atp-legacy-access-token";

    const legacy = buildLegacyEnvelope(plaintext);

    // No "vN:" prefix — decryptToken must fall back to the legacy layout.
    expect(legacy).not.toMatch(/^v\d+:/);
    expect(decryptToken(legacy)).toBe(plaintext);
  });

  it("rejects an envelope written under an unknown key id", () => {
    const stored = encryptToken("a token from a retired key");
    const parts = stored.split(":");

    // Rewrite the key-id segment to one the registry does not know.
    parts[1] = "rotated-out";
    const foreign = parts.join(":");

    expect(() => decryptToken(foreign)).toThrow(/Unknown Square token/);
  });

  it("throws when a ciphertext byte is flipped (GCM auth tag check fails)", () => {
    const stored = encryptToken("a plaintext long enough to flip a byte in");
    const parts = stored.split(":");

    const ciphertext = Buffer.from(parts[4], "base64");
    ciphertext[2] = ciphertext[2] ^ 0xff;
    parts[4] = ciphertext.toString("base64");
    const tampered = parts.join(":");

    expect(() => decryptToken(tampered)).toThrow();
  });

  it("throws when the auth tag is flipped (GCM auth failure)", () => {
    const stored = encryptToken("another plaintext value");
    const parts = stored.split(":");

    const tag = Buffer.from(parts[3], "base64");
    tag[0] = tag[0] ^ 0xff;
    parts[3] = tag.toString("base64");
    const tampered = parts.join(":");

    expect(() => decryptToken(tampered)).toThrow();
  });

  it("throws on a malformed versioned envelope", () => {
    expect(() => decryptToken("v1:default:only-three:parts")).toThrow(
      /Malformed versioned token envelope/,
    );
  });

  it("throws on gibberish input", () => {
    expect(() => decryptToken("not-a-real-encrypted-token")).toThrow();
  });
});
