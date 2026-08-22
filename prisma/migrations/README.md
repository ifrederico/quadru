# Migrations must be expand-only (to-do.md P2-11.3)

## The constraint

`scripts/deploy-production.sh` applies migrations before it restarts the app:

```
npx --no-install prisma migrate deploy   # new schema is live here
npm run build
sudo /usr/bin/systemctl restart quadruapp   # new code is live only here
```

Between those two lines the **previous release's process is still serving live
traffic against the new schema**. The build alone takes tens of seconds, the
restart adds more, and a build failure leaves the old code running against the
new schema indefinitely. So every migration has to satisfy:

> **N-1 code must keep working against N schema.**

This is not a style preference. A migration that has already committed cannot be
undone by failing the deploy, and Prisma has no down-migrations. The only way to
recover from a destructive migration is to write another migration, which means
a second full deploy while the app is broken.

The reverse direction, N code against N-1 schema, matters too: it is what a
rollback to the previous release runs into (`scripts/rollback-production.sh`
deliberately does not touch the schema, see `docs/deployment.md`). Additive
migrations satisfy both directions at once, which is the whole reason to prefer
them.

## What is safe in a single release

Anything the old code can ignore:

- `CREATE TABLE`
- `ADD COLUMN` that is nullable, or `NOT NULL` with a `DEFAULT`
- `CREATE INDEX` on a table small enough that the lock is a non-event
- adding a new enum value (add it; do not write it until the next release)
- backfilling data into a column the old code does not read

## What must be split across two releases

- `DROP COLUMN`, `DROP TABLE`
- `ALTER COLUMN ... SET NOT NULL`
- `ADD COLUMN ... NOT NULL` with **no** `DEFAULT`. The old release's `INSERT`s
  name every column but this one, and a required column with no default rejects
  every one of them from the instant the migration commits.
- `ADD CONSTRAINT ... CHECK | UNIQUE | FOREIGN KEY`, and `CREATE UNIQUE INDEX`.
  A constraint is enforced the moment it commits, against a release that was
  written to satisfy the OLD shape. Add it nullable/unenforced first, fix the
  writers, then constrain.
- any `RENAME`
- `DROP CONSTRAINT`
- `ALTER COLUMN ... TYPE`

`scripts/check-migration-safety.mjs` (npm script `check:migrations`, wired into
CI) fails the build on all of the above, scanning only the migrations **added**
in the change under review.

**A table this migration CREATEs is exempt** from the compatibility rules. The
hazard is the previous release using an object while the schema moves under it,
and the previous release cannot be using a table that did not exist. That is
what lets an ordinary Prisma migration for a new model through: it emits
`CREATE TABLE`, then a `CREATE UNIQUE INDEX` per `@unique` and an
`ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY` per relation, all in one file.

## How to split one

Renaming `SquareItem.name` to `SquareItem.title` is the worked example. It is
three releases, not two, and the middle one is the one people skip:

**Release 1 — expand.** Add `title` as a nullable column. Backfill it from
`name`. Ship code that writes BOTH columns and reads `name`. Old code, which
knows nothing about `title`, is unaffected.

**Release 2 — switch reads.** No migration at all. Ship code that reads `title`
and still writes both. Now a rollback to release 1 is still safe, because
release 1's code still maintained `name`.

**Release 3 — contract.** Only once release 2 is confirmed live and you would
not roll back past it: drop `name`, and stop writing it. This migration carries
the marker naming the expand half:

```sql
-- migration-safety: contract-of 20260724010000_add_square_item_title
ALTER TABLE "SquareItem" DROP COLUMN "name";
```

The checker verifies the named directory exists, sorts before this one, and is
not added in the same change. Expand and contract in one pull request is exactly
the failure the marker is meant to make impossible to do by accident.

**A marker clears exactly one statement**: the next one that ends after it, or
one ending on the marker's own line. It is not a file-wide waiver. A marker
written for a reviewed `DROP COLUMN` used to absolve every other destructive
statement in the file, including one appended later by somebody who never read
it.

## The index marker

`prisma migrate deploy` wraps each migration file in a transaction, and
`CREATE INDEX CONCURRENTLY` cannot run inside one. So on Prisma there are only
two honest answers for a plain `CREATE INDEX`, and the marker forces you to
write down which:

```sql
-- migration-safety: index-lock-reviewed per-tenant-row-counts-are-small
CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");
```

or build the index out of band with `psql` before the deploy and leave the
migration to `CREATE INDEX IF NOT EXISTS`, which then finds it already there.

This marker answers "how long is the lock", and nothing else. It **cannot**
clear a `CREATE UNIQUE INDEX` on an existing table: that one is a compatibility
problem (the previous release is still free to write the duplicate the index
forbids), so it needs the expand/contract split and the `contract-of` marker,
whether or not it is `CONCURRENTLY`.

## Verifying by hand

```
npm run check:migrations              # against origin/main
node scripts/check-migration-safety.mjs --base HEAD~1
node scripts/check-migration-safety.mjs --all   # audit everything, expect noise
```

`--all` reports the pre-guard migrations too. That is expected: they shipped
long ago and are not re-litigated by CI.
