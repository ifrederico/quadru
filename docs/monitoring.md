# Monitoring Quadru

This is the authoritative threshold document (to-do.md section 1). `docs/deployment.md`
links here and never repeats a number: two copies of a threshold is one copy that
is wrong.

Nothing here is installed yet. The repository side — the counters, the
`quadru-metrics` log line, the `/readyz` wiring — ships with this document; the
Better Stack account, the log shipper, and the monitors are operator steps in the
runbook at the end.

---

## 1. What is already true, before any external service

The app already answers the two questions a monitor needs to ask, and already
emits the numbers an alert would threshold on. What is missing is something
outside the box that looks.

- **`/livez`** — process liveness only. Registered before the access logger, so a
  probe every 30 seconds costs nothing and does not bury the access log.
- **`/readyz`** — 503 when the database is unreachable, when the schema in front
  of this process is not the one the build expects, when a worker loop has gone
  stale, or when production session encryption is not configured. Dependency
  failures are `{database, migration, worker, session_encryption}`.
- **Structured JSON on stdout**, captured by journald under the `quadruapp`
  systemd unit. Every line the alerts in section 4 select on carries `type` and
  `level` — the worker and drain sinks, the access log, the provider-call
  telemetry, and the individually-converted failure sites.

#### Not every line, and what that costs

Roughly eighty `console.*` calls in `app/` are still free text — dev-time
diagnostics, one-off warnings, and the noisier corners of the sync engine. That
is deliberate and out of scope here, but it is not free:

- **They are invisible to L12.** The catch-all fires on `level='error'`, so a
  free-text `console.error` does not count toward it. The one blunt rule meant to
  catch the error class nobody predicted cannot see the majority of the error
  sites.
- **They arrive unparsed.** Vector keeps a line it cannot parse as JSON (see the
  transform in step 2) rather than dropping it, so it ships — as an opaque
  `message` string, filterable only by substring, in a stream nothing thresholds.

The consequence to hold on to: an incident whose only evidence is a free-text
line will not page. It is findable — `journalctl -u quadruapp` still has it, and
searching Better Stack for a phrase still finds it — but somebody has to already
be looking. Converting a site is what moves it from "findable" to "alertable",
and the rule of thumb is to convert one the first time an incident makes you go
looking for it.

### Queue depth is reported, never failed on

`/readyz` reports `queue` and `counters` and nothing reads them back into
`failed`. Failing readiness on a backlog would take the app out of rotation at
the exact moment the release that drains the backlog is trying to go out, and the
backlog would then grow while nothing could be deployed. Every threshold on a
counter therefore lives on the LOG stream (section 4), not on the status monitor.

There is one apparent exception that is not one: a worker loop that stops ticking
DOES 503, through `worker.ok`. That is not a queue-depth threshold — it is "the
loops are not running in this process", which is a property of the process
answering, not of the work waiting.

### The counting blocks are for trusted callers only

`/readyz` has no authentication. `queue` and `counters` together are more than a
dozen unbounded aggregates over the busiest tables in the schema, so they are
collected only for a caller that presents `QUADRU_READINESS_TOKEN` or arrives
with no proxy headers at all (the local deploy probe). An anonymous caller gets
`{"status":"ready"}` with the same status code. The monitors in section 3 send
the token header, so they see the full body.

---

## 2. The service: Better Stack, free tier

**Decision: Better Stack.** The requirement that settles it is that a page has to
reach a phone at 3am, and there is one operator.

| | Better Stack free | Grafana Cloud free |
|---|---|---|
| Phone call / SMS alerting | unlimited | paid only (Grafana OnCall OSS was archived 2026-03) |
| Uptime monitors | 10, at 30s | synthetic monitoring, but paging is the gap above |
| Logs | 3 GB/month, 3-day retention | 50 GB/month, 14-day |
| Cost | $0 | $0 |

Self-hosting the monitor was rejected outright: a monitor that runs next to the
thing it monitors is a monitor that goes down with it, which is the failure
monitoring exists to prevent.

**The known weakness, and why it is closed.** Better Stack's HTTP monitor cannot
assert on a JSON field in the response. That would matter if `/readyz` returned
200 while something was wrong — but it does not: everything page-worthy is
already a 503. Field-level thresholds belong on the log stream anyway, which is
also what keeps "queue depth is reported, never failed on" true.

**Volume.** The `quadru-metrics` line is one JSON object every 30 seconds
(~35 MB/month). `/readyz` polls add ~15 MB/month; `/livez` is not logged at all.
Roughly 50 MB against a 3 GB allowance — an order of magnitude of headroom, which
is what pays for adding lines later without re-doing this decision.

**3-day retention** is mitigated by keeping 30 days locally in journald (runbook
step 0). Any question older than three days is answered on the host with
`journalctl`, not in the cloud.

**Upgrade trigger.** Move to a paid tier (~$24-30/mo) when any of: more than 10
things need monitoring; an incident needs log history older than 3 days more than
once; or log volume passes ~2 GB/month. None is true at one host and no users.

**If Better Stack is ever vetoed for Grafana**, four things change together: a
loopback-only `/metrics` exporter becomes required (never a public route), Vector
becomes Alloy, the Logs SQL queries below become LogQL, and phone alerting has to
be budgeted for.

---

## 3. Monitors (uptime checks)

Both send the header `X-Quadru-Readiness-Token: <QUADRU_READINESS_TOKEN>`, check
every **30 s** from **US + EU**, and alert only after **2 consecutive** failures
(one failed check from one region is a network event, not an outage).

| id | URL | Alerts on | Severity | What it distinguishes |
|---|---|---|---|---|
| **M1** | `https://your-app.example.com/readyz` | status ≠ 2xx | **PAGE** | The app itself: database unreachable, schema not the one this build expects, worker loops stale. |
| **M2** | `https://your-app.example.com/livez` | status ≠ 2xx | **PAGE** | The process, Caddy, or Cloudflare. |

M1 and M2 together are diagnostic: M1 red with M2 green is a dependency of the
app; both red is the process or the edge in front of it.

The token lives in the monitor's configuration and in `/opt/quadruapp/.env`. It
is never committed.

---

## 4. Log alerts

All of these run over the journald stream shipped in section 6. Field names are
exactly the ones the code emits; where a field is a counter it comes from the
`type: "quadru-metrics"` line, emitted once every 30 seconds by the worker.

**Severity vocabulary.** *PAGE* rings the phone. *digest* is a daily/periodic
summary — something to look at, not to wake up for.

| id | Selects | Threshold | Severity | Why this number |
|---|---|---|---|---|
| **L1** | `type='webhook-worker' AND event='metrics'` → `deadLetter` | `> 0` | digest; **PAGE** above 25 | One dead-lettered delivery is a bug to read about tomorrow. Twenty-five means a class of delivery is failing, and every one is a merchant change that silently did not happen. |
| **L2** | `syncJobDeadLetter` | `> 0` | digest; **PAGE** above 5 | A dead-lettered job is merchant-visible — it surfaces in the Settings banner — so the merchant may find out before you do. |
| **L3** | `type='webhook-worker' AND event='metrics'` → `oldestPendingAgeMs` | `> 900000` (15 min) for 2 consecutive samples | **PAGE** | Must exceed the longest LEGITIMATE head-of-line block, which is a full `CATALOG_REBUILD` crawl. **If `SWEEP_MAX_PAGES` is ever raised, re-derive this number** — see `docs/runbooks/catalog-ceiling-decision.md`. Two samples because one long crawl is not an incident. |
| **L4** | `syncJobOldestPendingAgeMs` | `> 1800000` (30 min) | digest; **PAGE** at 2 h | Jobs are minutes-long by design, so 30 minutes is "look at it" and two hours is "the drain is not draining". |
| **L5** | `type='provider-call' AND outcome='AUTH'` | any occurrence | **PAGE** | 401/403 and GraphQL auth errors are never retried and will not self-heal: a token was revoked, or a scope was removed. Every minute of delay is writes not happening. |
| **L6** | `type='provider-call' AND outcome='THROTTLED'` | `> 50` in 10 min | digest | Provisional — tune from a week's real baseline before trusting it. Throttling is normal; sustained throttling is a pacing bug. |
| **L7** | `reconcileTotalDrift` | `> 0` for 4 consecutive samples | digest | Drift that clears within two minutes is a race that resolved. Drift that persists is inventory disagreeing with itself. **Canary variant: fire on 1 sample** while a rollout stage is live (`docs/runbooks/inventory-sync-rollout.md`). |
| **L8** | `leaseExpiredWebhookInbox > 0 OR leaseExpiredSyncJob > 0` | 3 consecutive samples | digest | These are gauges of "stealable right now", not steal counters. One expired lease is the queue recovering from a dead process, exactly as designed; a lease that stays expired across samples means nothing is claiming it. |
| **L9** | `staleSyncLocks` | `> 0` | digest | A sync lock older than 20 minutes. Feeds step 3 of the containment procedure in `docs/deployment.md`. |
| **L10** | `oldestSnapshotAgeMs` | `> 604800000` (7 days) | weekly digest | A catalog snapshot a week old means a shop's rebuild has been failing quietly; the Compare page is serving stale rows with a stale badge nobody reads. |
| **L11** | `type='catalog-rebuild' AND event='catalog-rebuild-failed'` | ≥ 3 per shop per hour | digest | Repeated failure for ONE shop is the ceiling signal, not a transient. Feeds `docs/runbooks/catalog-ceiling-decision.md`. |
| **L12** | `level='error' AND NOT (type='http' AND path='/readyz')` | `> 20` in 15 min | digest | The catch-all. Deliberately blunt: it exists to catch the error class nobody predicted, so it must not be tuned so tightly that a new one slips under it. The one carve-out is readiness probes: every restart answers 503 until the app is up, and the access log records each as `level='error'` — a normal ~25s deploy or rollback would trip this rule on its own. Nothing is lost, because a genuine `/readyz` 503 already pages through M1. |
| **L13** | `event='session-encryption-key-missing'` | any occurrence | **PAGE once** | A production process without valid session-key material now refuses boot and cannot enter readiness; this line identifies the configuration failure immediately. In local/test it identifies the explicit plaintext fallback. See `docs/deployment.md`, "Session token encryption". |
| **L14** | `type='lifecycle' AND event='listening'` | — | **not an alert** | A dashboard annotation. Every restart draws a line, which is how a metric change gets attributed to a deploy instead of guessed at. |
| **L15** | `type='auth' AND event='shopify-offline-token-unrefreshable'` | any occurrence, grouped by `shop` | digest | Offline access tokens expire (about an hour) and are refreshed silently; a shop whose stored token is EXPIRED and has no refresh token cannot self-heal and needs to re-authorize. Without this line the failure reaches you as an anonymous 500 from the library's refresh path. Shopify asks apps to monitor token-refresh failures: <https://shopify.dev/changelog/offline-access-tokens-now-support-expiry-and-refresh>. |

### Saved query: catalog rebuild capacity

`docs/runbooks/catalog-ceiling-decision.md` sends you here for this. L11 tells
you a shop's rebuilds are failing; the ceiling decision needs the four capacity
numbers across every rebuild, successes and failures together, which is a query
and not an alert. Save it in Better Stack under **catalog rebuild capacity** so
it is one click during a decision instead of retyped under time pressure.

```sql
SELECT
  dt,
  JSONExtractString(raw, 'event')        AS event,
  JSONExtractString(raw, 'shop')         AS shop,
  JSONExtractString(raw, 'failedPhase')  AS failedPhase,
  JSONExtractInt(raw, 'expectedVariants') AS expectedVariants,
  JSONExtractInt(raw, 'crawlMs')         AS crawlMs,
  JSONExtractInt(raw, 'snapshotBytes')   AS snapshotBytes,
  JSONExtractInt(raw, 'peakRssBytes')    AS peakRssBytes,
  JSONExtractInt(raw, 'flipMs')          AS flipMs
FROM {{source}}
WHERE JSONExtractString(raw, 'type') = 'catalog-rebuild'
ORDER BY dt DESC
```

One field selects it, because `catalog-rebuild-measured` /
`-completed` / `-failed` all carry `type: "catalog-rebuild"` — they travel
through the sync-job worker's sink, which would otherwise stamp them
`sync-job-worker` and leave you matching three event names across a month of
drain chatter.

**Three days is the catch.** The free tier's retention is shorter than the
window a ceiling decision needs, so this query is the convenient copy, not the
authoritative one — pull the 30-day history off the host with the `journalctl` /
`jq` recipe in the runbook and treat this as the fast look. The panel built from
the same fields is item 8 of section 5.

### Counter reference

Every field on the `quadru-metrics` line, and what it is a gauge of. Any of them
may be `null` — that means the section could not be read, not that it was zero.

| Field | Meaning |
|---|---|
| `syncJobPending` / `syncJobProcessing` / `syncJobRetryable` / `syncJobDeadLetter` | Sync-job queue by status. |
| `syncJobOldestPendingAgeMs` | Age of the oldest job still waiting; 0 when none. |
| `reconcileShopsWithDrift` / `reconcileTotalDrift` | Shops whose last detection pass found drift, and the total drifted variants across them. |
| `reconcileShopsWithError` | Shops whose last reconciliation cycle ended in an error. |
| `reconcileOldestScheduleLagMs` | How far past due the most overdue reconciliation schedule is. A drain that stopped running shows up here and nowhere else. |
| `leaseExpiredWebhookInbox` / `leaseExpiredSyncJob` | Rows leased to a worker whose lease has already expired — stealable right now. |
| `staleSyncLocks` | Sync locks older than the 20-minute steal threshold. |
| `snapshotShops` / `oldestSnapshotAgeMs` | Catalog snapshots held, and the age of the oldest. |

---

## 5. Dashboard

One page, in this order — top to bottom is "is it up" to "is it healthy" to "is
it going to be a problem":

1. `/readyz` uptime and response latency (M1).
2. Restart annotations from L14.
3. Webhook inbox depth and dead letters.
4. Sync jobs: pending / dead-letter / oldest age.
5. `reconcileTotalDrift` over time.
6. Provider call outcomes, split by provider.
7. Error rate (`level='error'`).
8. Catalog rebuild capacity: `crawlMs`, `snapshotBytes`, `peakRssBytes`, `flipMs`
   — the four numbers that decide whether `SWEEP_MAX_PAGES` can be raised.

---

## 6. Operator runbook

### Step 0 — bound journald locally, first

Cloud retention is 3 days. Do this before anything else so that the local copy is
already the long one when the first incident happens.

```sh
sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/quadru.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=2G
MaxRetentionSec=30day
EOF
sudo systemctl restart systemd-journald
```

### Step 1 — Better Stack account and logs source

Sign up, create a **Logs source** of platform **Ubuntu**, and copy the **source
token** and **ingesting host**. The token is a credential: it goes on the host and
in the monitor configuration, never into this repository.

### Step 2 — install Vector and point it at the unit

```sh
curl -sSL https://telemetry.betterstack.com/setup-vector/ubuntu/$SOURCE_TOKEN | bash
```

Then replace the generated source with one that reads only Quadru's unit and
parses the JSON, so every field above is queryable rather than buried in a
message string. In `/etc/vector/vector.yaml`:

```yaml
sources:
  quadru_journald:
    type: journald
    # Filtering on the unit, not on a syslog identifier: this works whether or
    # not the unit sets SyslogIdentifier.
    include_units: ["quadruapp.service"]
    current_boot_only: false

transforms:
  quadru_parsed:
    type: remap
    inputs: ["quadru_journald"]
    source: |
      # Every application line is one JSON object. Lines that are not (a Node
      # stack trace, say) must still ship — dropping them would hide exactly the
      # crashes this exists to catch — so the parse failure is tolerated and the
      # raw message is kept.
      parsed, err = parse_json(.message)
      if err == null {
        . = merge(., object!(parsed))
      }

sinks:
  better_stack:
    type: http
    inputs: ["quadru_parsed"]
    uri: "https://<INGESTING_HOST>/"
    encoding:
      codec: json
    compression: gzip
    auth:
      strategy: bearer
      token: "<SOURCE_TOKEN>"
```

```sh
sudo systemctl restart vector
```

Confirm within 30 seconds that Live tail shows a line with
`"type":"quadru-metrics"`. If it does not, the counters are not reaching the
service and every alert in section 4 is silently inert — do not proceed.

### Step 3 — monitors

Create M1 and M2 exactly as in section 3, each with the readiness token header.

### Step 4 — log alerts

Create L1-L13 with the selections and thresholds in section 4. L14 is an
annotation, not an alert.

### Step 5 — dashboard

Build section 5.

### Step 6 — ring the phone, on purpose

Trigger a test page and confirm it reaches the phone, **before** the artifact
cutover. An alerting setup that has never fired is a hypothesis. The cutover
should be the first real thing it observes, not the first thing it tries to be.

### Step 7 — record the upgrade triggers

Note the three upgrade triggers from section 2 somewhere they will be re-read.

---

## 7. Answering a question without the cloud

The host keeps 30 days. Everything below works over SSH with no external service:

```sh
# Everything the app has said, newest last.
journalctl -u quadruapp -o cat

# Just the operational counters.
journalctl -u quadruapp -o cat | grep '"type":"quadru-metrics"'

# Catalog rebuild capacity telemetry, for the ceiling decision.
journalctl -u quadruapp -o cat --since '30 days ago' | grep '"type":"catalog-rebuild"'

# Everything that called itself an error.
journalctl -u quadruapp -o cat --since '1 day ago' | grep '"level":"error"'
```
