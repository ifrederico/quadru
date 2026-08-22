-- Square token encryption-key rotation job (to-do.md P3-14.2). A resumable
-- SyncJob type that re-encrypts every stored Square token under the current
-- encryption key (dual-read old key, single-write new key), verifying each
-- row's plaintext is unchanged. Adds the enum value the worker dispatches on;
-- no new table — the job reuses the durable SyncJob model.
ALTER TYPE "SyncJobType" ADD VALUE 'ROTATE_SQUARE_TOKENS';
