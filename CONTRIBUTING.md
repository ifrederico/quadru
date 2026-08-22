# Contributing to Quadru

Thanks for your interest in contributing. Quadru is a small, focused project
— please read this before opening a PR.

## Contribution terms

By submitting a pull request or other material intended for inclusion in
Quadru, you grant ifrederico, as the project owner, a non-exclusive,
irrevocable, worldwide, royalty-free, sublicensable, and transferable license
under the copyright, patent, and other intellectual-property rights you
control. This license permits the contribution to be used, copied, modified,
combined with other work, distributed, displayed, performed, and licensed
under open-source, commercial, or proprietary terms.

You keep ownership of your contribution and may use or license it elsewhere.
If it is included in Quadru or a product or service derived from Quadru, the
contribution will also remain available under the open-source license Quadru
used when you submitted it, currently AGPL-3.0-only.

You confirm that you have the right to submit the contribution, that it is
your original work or that you have identified and properly licensed any
third-party material, and that you have any permission required from your
employer or another rights holder. Contributions are provided as-is, without
warranties or a requirement that Quadru use them.

## Dev environment

You'll need:

- Node.js `>=20.19` (see `engines` in `package.json`)
- A [Shopify Partner](https://partners.shopify.com/) account with a
  development store, so you can install and test the app
- A [Square developer](https://developer.squareup.com/) account with a
  sandbox application, so you can test the Square connection without a real
  Square account

`.env.example` documents how to create both and what every variable is for.
Copy `shopify.app.toml.example` to `shopify.app.toml` and fill in your app's
`client_id`, or let `shopify app config link` generate it.

With Shopify CLI 4.x every `shopify app deploy` publishes the app configuration
of whichever file it is pointed at — scopes, webhook subscriptions and URLs, not
just extensions. There is no longer an `include_config_on_deploy` switch to opt
out of that. So **always pass `--config`** (production releases go through
`npm run deploy`, which passes `--config production`): a bare
`shopify app deploy` targets the CLI's current default config, and if that file
has drifted it will happily release a version that revokes scopes and drops
webhook subscriptions. `tests/production-app-config.test.ts` checks every
`shopify.app*.toml` present in your tree against the canonical scope set and
production's topics for exactly this reason, including the gitignored ones.

## Running the app

Use **two Shopify apps** so local development never touches the production
app's URLs: a production app (config in `shopify.app.toml`) and a dev app
(config in `shopify.app.dev.toml`, gitignored). Create the dev config once:

```sh
shopify app config link --config dev   # choose "Create new app", name it "<Yours> Dev"
```

Then day-to-day, start the named Cloudflare connector and Shopify CLI together:

```sh
npm install
pnpm dev
```

The dev script reads the tunnel token from
`~/.config/cloudflared/quadruapp-dev.token`, pins Shopify CLI to local port 3001,
and uses
`https://dev.your-app.example.com:3001` as the custom tunnel URL. The Cloudflare
published hostname must therefore forward to `http://localhost:3001`.

The production config has `automatically_update_urls_on_dev = false` as a
seatbelt: even a `shopify app dev` run against it won't rewrite the live
app's URLs. Deploying config changes to the production app stays explicit:
`npm run deploy` (which passes `--config production` — never run a bare
`shopify app deploy`, per the warning above), and review the diff it shows.

## Quality gates before opening a PR

All of these must pass locally:

```sh
npm run typecheck
npm run lint
npm test
```

### Shopify surface changes must be validated against the configured API version

A GraphQL field or extension target edited against the wrong Admin API
version fails at runtime in a merchant's admin, not in CI, so check the
documentation for the app's configured API version before editing and
validate the changed surface afterward:

- `extensions/export-to-square` (the `admin.product-details.action.render`
  action): check against the Admin UI Extensions docs for the version in its
  `shopify.extension.toml`, and validate the extension against that version
  and target.
- `extensions/sidekick-tools` (the `admin.app.tools.data` contract): check
  the current Sidekick app-tools documentation before editing; the response
  contract in `tools.json` is published to Shopify, so keep
  `tests/sidekick-tools-contract.test.ts` in step with it.
- Backend Shopify product and inventory GraphQL: check each operation
  against the app's configured Admin API version and validate every changed
  query or mutation.

## Dead-code janitor

Knip discovers unused files; a human decides. The scan is automated, the
deletion is not.

**Automatic:** `.github/workflows/dead-code-janitor.yml` runs Mondays at 03:17
UTC. It is read-only (`permissions: contents: read`) with no model step — it
scans, prints counts to the run's step summary, and uploads `reports/` as a
30-day artifact. It never deletes anything. Trigger it early with
`gh workflow run dead-code-janitor.yml`.

**Manual, in Claude Code:** `/dead-code-janitor` loads
`.claude/skills/dead-code-janitor/SKILL.md`, which proves one candidate is
unreachable from every entry point, deletes it, validates, and opens a **draft
PR**. It never merges and never pushes to `main` — pushing to `main` deploys to
production. Bounded to one chain, 3 files, 500 lines per run.

Look without involving a model:

```sh
npm run deadcode:scan    # writes reports/, prints the four counts
npm run deadcode:check   # raw knip output, both graphs
```

### Zero candidates is the correct result, not a broken scan

A file must be unused in **both** the complete graph and the strict production
graph before it is eligible. Production code that only tests import appears in
the production graph alone, so it is correctly ineligible — trusting that graph
by itself would delete working code and break the suite. As of 2026-07-26 the
complete graph reports 0 unused files, the production graph 6, and the
intersection is empty. Expect `Candidates: 0` most weeks.

Because a healthy scan and a broken parser would otherwise print identical
output, `scripts/scan-dead-code.mjs` refuses to report a silent zero. Three
guards, and it is worth knowing what each does *not* cover:

1. **Top-level shape** — throws unless the report has an `issues` array.
2. **Per-entry shape** — throws unless every entry has a string `file`, and
   unless any `files` array present holds `{ name: string }` items. It cannot
   require `files` to exist: on a clean tree no entry has one, so demanding it
   would fail every healthy run.
3. **Version pin** — throws if the installed knip is not
   `KNIP_VERIFIED_VERSION`. This is the only guard that catches a release
   *renaming* the `files` key, because such a rename is indistinguishable from
   "nothing is dead" by inspection alone.

So a knip upgrade is expected to fail this scan. That is the design. Re-read
`node_modules/knip/dist/reporters/json.d.ts`, confirm `unusedFiles()` still
reads the right field, prove it with a throwaway unused file, and only then
bump the constant. Bumping it without re-verifying re-opens exactly the failure
these guards exist to close, and does so invisibly.

The janitor only ever removes **whole files**. Knip also reports unused exports
and types; those are out of scope here, and most are module contracts or
tuning-constant blocks that should stay.

## Commit and PR conventions

- Imperative subject line ("Add X", "Fix Y", not "Added X" or "Fixes Y")
- One logical change per commit and per PR — keep unrelated cleanups out of
  the diff
- Explain the *why* in the PR description, not just the *what*

## What won't be accepted

- Secrets, tokens, or fixtures containing real merchant data of any kind
- Business logic specific to Té or any other single merchant — Quadru is a
  general-purpose tool for any Shopify + Square merchant, not a bespoke
  integration
