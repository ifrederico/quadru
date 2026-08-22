# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/ifrederico/quadru/security/advisories/new).
Do not open a public GitHub issue for security reports — give us a chance to
investigate and ship a fix first.

Include as much detail as you can: affected component, reproduction steps,
and potential impact. We'll acknowledge your report and follow up as we
investigate.

## Supported versions

Only the latest commit on `main` is supported. Quadru does not maintain
long-lived release branches.

## Scope highlights

- **Square token encryption at rest.** Square access and refresh tokens are
  encrypted with AES-256-GCM before being stored, using
  `SQUARE_TOKEN_ENCRYPTION_KEY`.
- **Shopify session token encryption at rest.** The session's access token and
  refresh token are encrypted with the same AES-256-GCM envelope before the
  session storage adapter writes them, using `SHOPIFY_SESSION_ENCRYPTION_KEY`.
  They are plaintext only inside a live `Session` object, never in the
  production database. Production boot, readiness, and session writes fail
  closed when the key is absent; local/test instances retain an explicit,
  loudly logged plaintext fallback for development and migration testing.
- **Per-shop data isolation.** Every table that stores shop-derived data is
  scoped by `shop`; there is no cross-tenant read path.
- **Webhook HMAC verification.** All Shopify webhooks are verified via
  `authenticate.webhook()`, which rejects requests with an invalid or
  missing HMAC signature before any handler code runs.

## A note on key rotation

Rotating `SQUARE_TOKEN_ENCRYPTION_KEY` invalidates every stored Square
token. After rotating it, every merchant will need to reconnect their Square
account — treat this as a last resort, not a routine operation.

Both key registries support a dual-read rotation instead: add the new key to
`*_KEYS` alongside the outgoing one, point `*_KEY_ID` at it, re-encrypt
everything (the `ROTATE_SQUARE_TOKENS` job for Square,
`scripts/encrypt-session-tokens.ts` for sessions), and drop the outgoing key
only once the verification reports nothing remaining. Swapping a key without
that sequence is what forces the reconnect above; for sessions it forces every
merchant through re-authentication instead.
