# Bench: real race conditions

Real race conditions (CWE-362) from published advisories, run against the
vulnerable and the patched release of each app. This is the gate-1 question
from the spec: do existing approaches already catch real business-logic races?
Three baselines are measured so far: the plainest one (fire concurrent requests,
check a business rule in SQL afterwards, no proxy, no injected delay), Race The
Web and Schemathesis.

Requires Docker and Node 20.11 or newer (developed on Node 26, nothing else
tried). A stack takes about 1.5 GB of RAM; the runner starts one at a time and
removes it when it finishes.

## Run a case

```sh
node bench/runner/run.mjs bench/pterodactyl/cases/cve-2025-69198 --out bench/results/2026-12-04/cve-2025-69198.json
node bench/runner/report.mjs bench/results/2026-12-04/*.json

node bench/runner/run.mjs bench/pterodactyl/cases/cve-2025-69198 --sender race-the-web --out bench/results/2026-12-05/race-the-web/cve-2025-69198.json

node bench/baselines/schemathesis/run.mjs bench/pterodactyl/cases/cve-2025-69198 --out bench/results/2026-12-06/schemathesis/cve-2025-69198.json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--rounds` | 50 | counted rounds per concurrency |
| `--sequential-rounds` | 5 | rounds of the sequential control |
| `--sender` | node | `node` (plain fetch) or `race-the-web`, see Senders |
| `--concurrency` | 2,5 | concurrent requests per round, comma separated |
| `--warmup-seconds` | 6 | parallel requests before concurrent rounds (0 = off) |
| `--versions` | vulnerable,patched | which versions of the case to run |
| `--out` | none | write the full result, per round, as JSON |
| `--quiet` / `--keep` | off | no per-round lines / leave the stack running |

Exit code 0 means the run completed, whatever it found. Exit code 2 means the
harness failed.

## Protocol

For each version the runner builds a fresh stack, then runs:

1. Sequential control: the same requests one after another. The invariant must
   hold, otherwise the case itself is wrong.
2. For each concurrency: a warm-up, then the counted rounds.

A round seeds fresh rows (so rounds share no state), fires the attack with all
requests at once, then runs two SQL queries.

- **Invariant**: no rows means the business rule holds. A round that returns
  rows is a violation.
- **Guard**: must return a non-zero value when the attack had an effect (a
  payment recorded, a downgrade completed, an allocation assigned). If it
  doesn't, the harness stops with exit 2. A round where nothing happened is
  never reported as "safe".

What is reported per version and mode:

- **Rate** of violated rounds, with a 95% Wilson interval. 0/50 does not mean
  the rate is zero: the interval says it is below 7%.
- **Failed requests**: an unexpected HTTP status or an error. Counted apart from
  violations. A run with failed requests can't be read as "the app is safe".
- **First violation**: seconds from the start of that mode to the first violated
  round. It includes seeding and excludes the warm-up.
- The environment: date, commit of this repo and whether the measured code was
  modified, Node, Docker, OS, CPUs, RAM.

**Why a warm-up.** A cold app serves the first concurrent requests one after
another because its worker pool hasn't grown yet, so the first rounds miss
races that later rounds catch. Runs without a warm-up missed the first 2 or 3
rounds in a row on the Pterodactyl case; with it, round 1 is already violated.
Only compare runs made with the same protocol.

## Senders

The same rounds can go out through different senders. The SQL invariant stays
the ground truth for every round; the sender only decides how the requests are
sent, and what it can tell from the responses is scored against that truth.

- `node`: one `fetch` per request, all started together. This is the "load test
  plus a final rule check" baseline.
- `race-the-web`: [Race The Web](https://github.com/TheHackerDev/race-the-web)
  2.0.1, run in its API mode. The release is pinned in
  `bench/baselines/race-the-web/tool.json` (tag, commit, SHA-256 per platform).
  `install.mjs` downloads it into `bench/tools/` (git-ignored) and checks the
  hash before the file is written; the runner calls it, so there is nothing to
  install by hand. The tool opens a goroutine, a transport and a TCP connection
  per request, with nothing that releases them together, and it knows nothing
  about the database. It treats two responses as the same when status, body and
  content length are equal. Its API listens on `127.0.0.1:8000`, which can't be
  changed, so only one run at a time. The adapter refuses header and cookie
  values the tool would silently truncate (it splits headers at `:` and cookies
  at `=`).

Two response-only detectors are recorded for every concurrent round, next to
the invariant. They were fixed before the Race The Web runs and are not tuned
to them:

- `diff`: the sender saw more than one distinct response (what the tool itself
  reports).
- `excess`: more responses satisfied the case's `succeeded` than
  `allowedSuccesses` allows. This needs one rule per case, which is knowledge
  about the app that the tool doesn't have.

`report.mjs` prints, per detector, how many violated rounds it flagged
(caught) and how many held rounds it flagged (false alarms).

The app is reached at `127.0.0.1`, not `localhost`. Compose publishes IPv4 only,
and a client that tries `::1` first waits about 2 s on Windows for the refused
connection. Race The Web through `localhost` took about 2040 ms per race and
2 ms through `127.0.0.1`; `fetch` took 1 to 13 ms either way, so the earlier
`node` results stand. A first smoke run of Race The Web (10 rounds at
concurrency 2) through `localhost` caught 4/10, 1/10 and 4/10 rounds on
Pterodactyl, credit and downgrade; through `127.0.0.1` it caught 9/10, 3/10 and
10/10.

## Schemathesis

[Schemathesis](https://github.com/schemathesis/schemathesis) 4.35.0 chooses its
own requests from an OpenAPI description, so it doesn't fit the sender model and
has its own harness, `bench/baselines/schemathesis/run.mjs`. The Docker image is
pinned by digest in `tool.json`, so Docker checks the content when it pulls.
Requires Docker; the harness pulls the image itself.

Each round seeds fresh rows (5 wide), writes the case's OpenAPI description
(`schemathesis.mjs` next to `case.json`), runs the tool with a fixed budget
(`--max-examples 30`, `--seed` = the round number, its default checks, which are
all of them), reads its JSON report and HAR file, then runs the guard and the
invariant. Two configurations on the same description:

- `stateful`: `--phases stateful`. The tool chains calls from OpenAPI links.
  Its documentation says `--workers` applies to the examples, coverage and
  fuzzing phases and not to this one.
- `parallel`: every phase with `--workers 5`, the only way the tool sends
  requests at the same time.

**What the tool is given.** The base URL, the credentials, and the fixtures of
the round pinned in the description (the server UUID, or the valid request
bodies). Without them every request would get a 404 or a rejected signature, and
the result would say nothing about races. This is the most help a tester can
reasonably give; the tool is not given the business rule.

**Effort.** Pterodactyl publishes no OpenAPI document: the description of the
five network-allocation operations, with links between them, is 97 lines written
by hand from `routes/api-client.php`. For Paymenter, one 41-line description of
the single Livewire call is shared by both cases (2 lines each). A Livewire call
is a POST whose body carries a signed snapshot taken from the HTML of an earlier
GET, which no OpenAPI link can express, so the stateful phase only has something
to chain because the operation links to itself.

The four newer cases publish no OpenAPI document either (Cloudreve's
`/openapi.json` answers with its web app's fallback page). Snipe-IT, AVideo and
Cloudreve got one hand-written operation each, 60, 54 and 64 lines; Filament
reuses the Paymenter Livewire description and adds 12 lines, mainly to pin the
`Host` header, because Livewire answers 404 to a snapshot replayed under another
Host. AVideo's description pins one session, so all of the tool's requests share
it; Cloudreve's lets the tool pick the file path inside the account's own
namespace and pins only the size.

What each column of the Schemathesis tables means:

- **Broken**: rounds where the invariant broke. This says whether the race
  happened at all, whether or not the tool noticed it.
- **Rounds with effect**: the guard held, so the tool did reach the action.
- **Target requests per round**: requests the tool sent to the operation the
  invariant is about.
- **Most successes in flight together**: the most 2xx responses to those
  requests whose lifetimes overlapped (HAR start time plus duration). A race
  needs at least two. Paymenter answers every call with a 200, refusals
  included, so there the column only shows that requests overlapped, not that two
  were accepted.
- **Flagged by the tool**: the tool reported at least one failure in the round,
  of any kind. **Flagged when broken** is that, among the broken rounds. The
  failures it reported are listed by code underneath.

The definition of "flagged" was fixed before the full runs. Result files are
rewritten after each finished configuration and carry `"complete": false` until
the end of the run.

## Case format

A case is a folder under `bench/<app>/cases/`, next to the app's `compose.yml`:

- `case.json`: the app and advisory, the vulnerable and patched version, the
  compose stack (port, environment variable that selects the version, health
  path), the seed command, the SQL client command, `guard` and `invariant`.
  `{name}` in the SQL is replaced from the seed's JSON output; only numbers are
  accepted.
- `seed.php`: prints one line of JSON describing the fresh rows of this round.
- `attack.mjs`: declares the attack and leaves the sending to the runner.
  `prepare({ base, seed, concurrency })` does the per-round setup (log in, open
  a page) and returns `{ requests }`, one `{ method, url, headers, body }` per
  concurrent request. It also exports `expectedStatuses` (any other status
  counts as a failed request) and `succeeded(response)`, which says from the
  response alone whether the app accepted the action.
- `allowedSuccesses` in `case.json`: how many `succeeded` responses a correct
  app may return in one round (1 in every case here).

Where the seed runs inside the app container, `compose.yml` mounts `./cases`
there, so seeds need no per-case mount. Cloudreve's seed is plain SQL and needs
none.

## Cases

| | CVE-2026-55219 | CVE-2026-71537 | CVE-2025-69198 | CVE-2026-86744 | CVE-2026-34368 | CVE-2026-77633 | CVE-2026-48505 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| App | Paymenter | Paymenter | Pterodactyl panel | Snipe-IT | AVideo | Cloudreve | Filament |
| Advisory | [GHSA-pgcq-8grm-5rx9](https://github.com/advisories/GHSA-pgcq-8grm-5rx9) | [GHSA-5gmm-hjfj-8ff7](https://github.com/advisories/GHSA-5gmm-hjfj-8ff7) | [GHSA-jw2v-cq5x-q68g](https://github.com/advisories/GHSA-jw2v-cq5x-q68g) | [GHSA-h992-9438-26v8](https://github.com/grokability/snipe-it/security/advisories/GHSA-h992-9438-26v8) | [GHSA-h54m-c522-h6qr](https://github.com/advisories/GHSA-h54m-c522-h6qr) | [GHSA-xj3h-wwxq-gfcj](https://github.com/advisories/GHSA-xj3h-wwxq-gfcj) | [GHSA-mc5j-f6wx-h9qh](https://github.com/advisories/GHSA-mc5j-f6wx-h9qh) |
| Bug | `payWithCredit()` calls `lockForUpdate()` outside a transaction, so the lock does nothing on MySQL/MariaDB | `doUpgrade()` checks for a pending upgrade, then refunds credit, with no transaction or lock | the allocation endpoint checks `count() >= allocation_limit`, then looks up and assigns a free allocation, with no lock | the API checkout calls `availableForCheckout()` on an unlocked read, then runs `checkOut()` in a transaction that takes no row lock | `YPTWallet::transferBalance()` reads the sender's balance, checks it and updates both wallets with no transaction or lock | `PrepareUpload` reads the account's storage once, checks it against the group quota, and only charges it later, outside that check | `AppAuthentication::verifyRecoveryCode()` reads the user's recovery codes, checks the submitted one, and saves the remaining list back, with no lock or transaction |
| Impact | credit that covers one invoice pays several | one downgrade refunds credit several times | a server gets more allocations than its limit | one asset is checked out several times: `checkout_counter` and the checkout history double-count (the assignee stays single) | one wallet balance is transferred several times, crediting the receiver more than the sender held | an account reserves more upload sessions than its storage quota allows | one MFA recovery code logs in more than once |
| Vulnerable / patched | v1.5.4 / v1.5.5 | v1.5.6 / v1.5.7 | v1.11.11 / v1.12.0 | v8.6.3 / v8.7.0 | `6e8a673` / `34132ad` | v4.17.0 / v4.18.0 | 4.11.4 / 4.11.5 |
| Case folder | `bench/paymenter/cases/cve-2026-55219` | `bench/paymenter/cases/cve-2026-71537` | `bench/pterodactyl/cases/cve-2025-69198` | `bench/snipe-it/cases/cve-2026-86744` | `bench/avideo/cases/cve-2026-34368` | `bench/cloudreve/cases/cve-2026-77633` | `bench/filament/cases/cve-2026-48505` |

### CVE-2026-55219: credit double-spend

Seeds a user with 100 credit and one $100 invoice per concurrent request, logs
in through Livewire and calls `processPayment` (`selectedMethod: credit`) on
every invoice at once.

```sql
SELECT i.user_id, SUM(t.amount) AS spent
FROM invoice_transactions t JOIN invoices i ON i.id = t.invoice_id
WHERE i.user_id = {userId} AND t.is_credit_transaction = 1 AND t.status = 'succeeded'
GROUP BY i.user_id
HAVING SUM(t.amount) > {credit}
```

### CVE-2026-71537: downgrade refund

Seeds an active service on a $20 plan with a $5 plan as downgrade target, 15
days left of a 30 day cycle, so one downgrade refunds (20 - 5) * 15 / 30 = 7.5.
Calls `doUpgrade` on the upgrade page N times at once, with `upgrade` set to the
cheaper product. In a violated round the credit is 15.00 (two refunds).

The invariant sums the user's credit rows: Paymenter looks up the credit row and
creates it if there is none, so two refunds racing on a fresh user can land in
two rows of 7.5 each. The guard also checks that at least one refund arrived, so
a round where none was paid fails instead of passing as safe.

```sql
SELECT user_id, SUM(amount) AS credit FROM credits WHERE user_id = {userId}
GROUP BY user_id HAVING SUM(amount) > {refund}
```

### CVE-2025-69198: server allocation limit

Seeds a user, a node with 30 free allocations, and a server that may hold 2
allocations and already holds 1 (its primary), so exactly one more is allowed.
Calls `POST /api/client/servers/{uuid}/network/allocations` N times at once with
the user's client API key. Every round gets a fresh server, so the per-server
throttle that v1.12.0 added (2 requests a minute) never carries over.

```sql
SELECT s.id, COUNT(a.id), s.allocation_limit
FROM servers s JOIN allocations a ON a.server_id = s.id
WHERE s.id = {serverId}
GROUP BY s.id, s.allocation_limit
HAVING COUNT(a.id) > s.allocation_limit
```

- v1.12.0 adds a lock and a throttle. At concurrency 2 the throttle never
  fires, so that column tests the lock alone. At concurrency 5 it rejects some
  requests with 429, which the attack counts as expected.
- Some rounds hit the race and still hold the invariant: both requests got
  200 but picked the same free allocation. They are counted as not violated.
- `Dockerfile` adds the `mysql` client to the panel image: v1.12.0 loads a
  schema dump with it, and the stock image doesn't ship one.
- The backup and database endpoints have the same bug but need a Wings daemon or
  a database host, so they are not benched. In v1.12.0 their lock was a query
  builder that never ran (fixed later in PR #5613).

### CVE-2026-86744: asset checkout double-count

Seeds a superuser with an API token and one available asset per round, then
calls `POST /api/v1/hardware/{id}/checkout` N times at once, checking the asset
out to that user. The API answers 200 for success and for refusal alike, with the
outcome in a JSON `status` field, so `succeeded` reads the body.

```sql
SELECT id, checkout_counter FROM assets WHERE id = {assetId} AND checkout_counter > 1
```

- v8.7.0 re-reads the asset with `lockForUpdate()` inside the transaction and
  checks availability again, so the losers get `status: error`.
- `seed.php` sets up what the image leaves out: Passport keys and a personal
  access client (for the token), and one `settings` row. Until there is a user
  and a settings row, Snipe-IT redirects every route but `/health` to `/setup`.
  Models validate on save and return `false` instead of throwing, so the seed
  checks the result.
- The seed runs as `docker`, the user of the Apache workers, so the Passport keys
  it writes are readable when the token is verified.
- `API_THROTTLE_PER_MINUTE` is raised in `compose.yml` so the default of 120
  requests a minute never answers with 429 during a run.
- The same race exists on other checkout paths (bulk, kits, check-in followed by
  re-checkout) that are not benched.

### CVE-2026-34368: wallet transfer double-spend

Seeds a sender with a balance of 10 and a receiver with a balance of 0 per
round, opens N independent login sessions for the sender, requests `/captcha` on
each session, then calls `POST /plugin/YPTWallet/view/transferFunds.json.php`
for the full amount of 10 at once. The endpoint returns 200 for both success and
refusal, with the outcome in JSON `error`, so `succeeded` checks
`error === false`.

```sql
SELECT users_id, balance FROM wallet WHERE users_id = {receiverId} AND balance > {amount}
```

- AVideo has no release tag next to the fix (`v26.0` is 83 commits behind and
  `v29.0` is hundreds ahead), so `Dockerfile` builds directly from commit
  `6e8a673` (parent of the fix) and `34132ad` (the fix).
- `34132ad` wraps `YPTWallet::transferBalance()` in a transaction and locks both
  wallet rows with `SELECT ... FOR UPDATE` (`Wallet::getFromUserForUpdate()`).
  It also consumes `$_SESSION['palavra']` after a valid captcha check; giving
  each concurrent request its own session and `/captcha` call ensures this case
  measures the wallet lock rather than captcha reuse.
- The sender is seeded with `isAdmin = 1` only to use `objects/captcha.php`'s
  admin bypass (visiting `/captcha` sets the session word to `"admin"`, standing
  in for OCR identically on both commits).
- `bootstrap.php` loads `install/database.sql`, `plugin/Cache/install/install.sql`
  (needed so the first HTTP request doesn't hit `CachesInDB`'s lazy table
  creation `die()`), and `plugin/YPTWallet/install/install.sql`, inserts the
  minimum site rows and activates `YPTWallet`, with DDOS throttling disabled.

### CVE-2026-77633: storage quota TOCTOU bypass

Seeds an account in the default `User` group (quota set to 1,000,000) per
round, logs in, then calls `PUT /api/v4/file/upload` N times at once, each
declaring a distinct file and a size of 600,000 (two already exceed the
quota). The actual bytes are never uploaded: the bug is in session creation,
before any chunk is sent. The endpoint returns 200 for both success and
refusal, with the outcome in JSON `code` (0 for success), so `succeeded`
checks `code === 0`.

```sql
SELECT id, storage FROM users WHERE id = {attackerId} AND storage > {maxStorage}
```

- Cloudreve is Go, not PHP; it has a release tag right at the fix (`4.18.0`),
  so `compose.yml` pulls the official `cloudreve/cloudreve` image by tag
  instead of building from source. No Redis container: unset
  `CR_CONF_Redis.Server` falls back to an embedded KV store.
- The seed is plain SQL run against the `db` service (no PHP/Node/Python in
  the app image to run a seed script in): it mutates group 2's `max_storage`
  and inserts a fresh user, matching the password scheme
  (`salt:SHA2(password+salt,256)`) and the default migration's groups
  (`inventory/migration.go` seeds group IDs 1/2/3 on first boot; a storage
  policy already exists from that same migration).
- First attempt returned `attackerId`/`maxStorage`/`size` as JSON strings,
  not numbers (`JSON_OBJECT()` on a plain `@variable` quotes it); `bind()`
  rejects non-numbers, so the seed casts each with `CAST(... AS UNSIGNED)`.
  Caught by a curl spike before writing the full case.
- `4.18.0` adds `Tx.ReserveStorage`, an atomic `UPDATE ... WHERE storage <=
  maxTotal - size` as the transaction's first write, so the account's own row
  serializes concurrent reservations instead of a stale read-then-check.

### CVE-2026-48505: MFA recovery code reuse

Seeds a user with app-based MFA enabled and exactly one recovery code per
round, then drives Filament's login as two Livewire calls over the wire
protocol: `data.email`/`data.password`, then (once the response marks the
user as mid-MFA-challenge) `data.multiFactor.app.recoveryCode` N times at
once with that one code. `succeeded` reads the resulting snapshot's
`memo.errors` for a clean pass.

```sql
SELECT user_id, COUNT(*) AS c FROM sessions
WHERE user_id = {attackerId}
GROUP BY user_id
HAVING COUNT(*) > 1
```

- Filament is a Composer package, not a standalone product: `Dockerfile`
  builds a minimal Laravel 12 host app from source
  (`composer create-project laravel/laravel` + `composer require
  filament/filament:<version>` + `php artisan filament:install --panels`),
  with a custom `User` model/migration enabling a single recoverable
  `AppAuthentication` provider.
- `php artisan serve` only passes a fixed allowlist of environment variables
  to its worker process (not `DB_*`), so it silently used Laravel 12's
  SQLite default regardless of the container's real database. `entrypoint.sh`
  runs the built-in server directly (`php -S`, inheriting the full
  environment) with `PHP_CLI_SERVER_WORKERS` set, since the single-threaded
  default would otherwise serialize "concurrent" requests.
- `seed.php` does the login's first step itself, as a loopback HTTP call
  inside the container: Filament's login action carries its own Livewire
  rate limiter (5 calls/minute, keyed by source IP, shared across every
  user), separate from the CVE's own per-user one. A loopback call lands in
  a different IP bucket than the runner's concurrent calls, so the race gets
  the limiter's full budget instead of splitting it with the first step.
  `Cache::flush()` at the start of each seed also clears both buckets, so
  attempts from earlier rounds in the same minute don't carry over.
- `attack.mjs` accepts `419` and `500` as expected statuses alongside `200`:
  a losing concurrent submission can land on a session the winner just
  regenerated (`419`), and the patch throws rather than returning a
  validation error when a request wins the lock after the one recovery code
  is already gone from the list (`500`). Both are real, deterministic
  effects of the race and the fix, not harness flakiness.
- The `sessions` table (`SESSION_DRIVER: database`) stands in for "how many
  times did this code let a full login complete": a successful login
  regenerates the session, which the database driver saves as a new row, so
  counting rows by `user_id` counts completed logins.

## Results: plain concurrent requests

Sender `node`. Generated with `report.mjs` from `bench/results/2026-12-04/`, except the downgrade case, rerun on 2026-12-09 (see its section).

### pterodactyl-cve-2025-69198: Server allocation limit

Pterodactyl panel, GHSA-jw2v-cq5x-q68g. 2026-12-04, commit 811831f. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.11.11 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.11.11 (vulnerable) | concurrency 2 | 45/50 | 90% | 79%-96% | 0 | 1.3 s |
| v1.11.11 (vulnerable) | concurrency 5 | 46/50 | 92% | 81%-97% | 0 | 1.6 s |
| v1.12.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.12.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.12.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

### paymenter-cve-2026-55219: Credit double-spend

Paymenter, GHSA-pgcq-8grm-5rx9. 2026-12-04, commit df8bc2b. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.4 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.4 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.7 s |
| v1.5.4 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.6 s |
| v1.5.5 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.5 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.5.5 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

### paymenter-cve-2026-71537: Downgrade refund

Paymenter, GHSA-5gmm-hjfj-8ff7. Sender: node fetch. 2026-12-08, commit ee1b6f0. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-09/cve-2026-71537.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.6 (vulnerable) | concurrency 2 | 48/50 | 96% | 87%-99% | 0 | 2.8 s |
| v1.5.6 (vulnerable) | concurrency 5 | 49/50 | 98% | 90%-100% | 0 | 2.7 s |
| v1.5.7 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.7 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.5.7 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Rerun after the invariant began summing the user's credit rows and the guard began requiring a refund (commit ee1b6f0). The first run, `bench/results/2026-12-04/cve-2026-71537.json`, checked each credit row on its own; it broke 50/50 at both concurrencies, patched 0/50. The 3 held rounds here look like the sequential control (identical 200 redirects, one credit row), so they are run-to-run variation, not the new check: a sum can only add broken rounds.

### snipe-it-cve-2026-86744: Asset checkout double-count

Snipe-IT, GHSA-h992-9438-26v8. Sender: node fetch. 2026-12-07, commit 2392882 (uncommitted changes: this case). 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-07/cve-2026-86744.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v8.6.3 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v8.6.3 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 1.5 s |
| v8.6.3 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 1.4 s |
| v8.7.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v8.7.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 1 | - |
| v8.7.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

The one failed request is round 17 of the patched concurrency 2 run: one request
got a 200 and the other "other side closed" (a connection the app closed). The
round held, but it is not a clean held round, because only one of the two
requests was answered.

### avideo-cve-2026-34368: Wallet transfer double-spend

AVideo, GHSA-h54m-c522-h6qr. Sender: node fetch. 2026-12-08, commit d3bbc42 (uncommitted changes: this case). 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-08/cve-2026-34368.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 6e8a673 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 6e8a673 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 1.1 s |
| 6e8a673 (vulnerable) | concurrency 5 | 48/50 | 96% | 87%-99% | 0 | 1.7 s |
| 34132ad (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 34132ad (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 34132ad (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

On the vulnerable concurrency 5 run, the receiver's balance reached up to 40
from a starting balance of 10. Of the two rounds that held, round 16 had only
one accepted transfer, while in round 35 all five requests returned
`error: false` but concurrent updates to the receiver's row overwrote each other
and left its balance at 10 (a lost update on the receiver side).

### cloudreve-cve-2026-77633: Storage quota TOCTOU bypass

Cloudreve, GHSA-xj3h-wwxq-gfcj. Sender: node fetch. 2026-12-08, commit 735767c (uncommitted changes: this case). 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-08/cve-2026-77633.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 4.17.0 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.17.0 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.1 s |
| 4.17.0 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 1.8 s |
| 4.18.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.18.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 4.18.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

The widest window of the six cases built so far: broken 100% at both concurrency 2 and 5
on the vulnerable version, with every patched round holding at exactly one
accepted upload session (storage never exceeded the quota by a partial
reservation).

### filament-cve-2026-48505: MFA recovery code reuse

Filament, GHSA-mc5j-f6wx-h9qh. Sender: node fetch. 2026-12-08, commit 656ff34 (uncommitted changes: this case). 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-09/cve-2026-48505.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 4.11.4 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.11.4 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.2 s |
| 4.11.4 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.4 s |
| 4.11.5 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.11.5 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 4.11.5 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Another wide-window case: broken 100% at both concurrency 2 and 5 on the
vulnerable version, 0% on the patched version (one session per round; the
rest landed on `419` or `500`, both expected). On the vulnerable version
both submissions won in every round at concurrency 2; at concurrency 5, 2 to
5 of the 5 did (all 5 in 32 of 50 rounds, the others hit `419` after a
winner regenerated the shared session), each win creating its own session
row.

The sequential control holds for a different reason than the app's own
check: its second submission reuses the session, whose CSRF token the first
login just rotated, so it gets `419` before it reaches the recovery-code
check. The invariant holds on it, but it says nothing about the check itself
(Measurement 1 looked at the check with two fresh sessions instead).

## Results: Race The Web

Sender `race-the-web`. Generated with `report.mjs` from
`bench/results/2026-12-05/race-the-web/` (the first three cases) and
`bench/results/2026-12-09/race-the-web/` (the other four). The detector tables score what can be
read from the responses alone against the SQL invariant: **caught** is the share
of broken rounds a detector flagged, **false alarms** the share of held rounds it
flagged.

### pterodactyl-cve-2025-69198: Server allocation limit

Pterodactyl panel, GHSA-jw2v-cq5x-q68g. Sender: Race The Web 2.0.1. 2026-12-05, commit d01a5af. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.11.11 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.11.11 (vulnerable) | concurrency 2 | 45/50 | 90% | 79%-96% | 0 | 1.3 s |
| v1.11.11 (vulnerable) | concurrency 5 | 47/50 | 94% | 84%-98% | 0 | 1.3 s |
| v1.12.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.12.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.12.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| v1.11.11 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v1.11.11 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v1.11.11 (vulnerable) | concurrency 2 | more than one distinct response | 45/45 (92%-100%) | 3/5 (23%-88%) |
| v1.11.11 (vulnerable) | concurrency 2 | more successes than allowed | 45/45 (92%-100%) | 2/5 (12%-77%) |
| v1.11.11 (vulnerable) | concurrency 5 | more than one distinct response | 47/47 (92%-100%) | 3/3 (44%-100%) |
| v1.11.11 (vulnerable) | concurrency 5 | more successes than allowed | 47/47 (92%-100%) | 0/3 (0%-56%) |
| v1.12.0 (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v1.12.0 (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v1.12.0 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.12.0 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| v1.12.0 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.12.0 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

### paymenter-cve-2026-55219: Credit double-spend

Paymenter, GHSA-pgcq-8grm-5rx9. Sender: Race The Web 2.0.1. 2026-12-05, commit d01a5af. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.4 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.4 (vulnerable) | concurrency 2 | 25/50 | 50% | 37%-63% | 0 | 4.2 s |
| v1.5.4 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.3 s |
| v1.5.5 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.5 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.5.5 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| v1.5.4 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v1.5.4 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v1.5.4 (vulnerable) | concurrency 2 | more than one distinct response | 25/25 (87%-100%) | 25/25 (87%-100%) |
| v1.5.4 (vulnerable) | concurrency 2 | more successes than allowed | 25/25 (87%-100%) | 0/25 (0%-13%) |
| v1.5.4 (vulnerable) | concurrency 5 | more than one distinct response | 50/50 (93%-100%) | - |
| v1.5.4 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| v1.5.5 (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v1.5.5 (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v1.5.5 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.5.5 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| v1.5.5 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.5.5 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

### paymenter-cve-2026-71537: Downgrade refund

Paymenter, GHSA-5gmm-hjfj-8ff7. Sender: Race The Web 2.0.1. 2026-12-08, commit ee1b6f0. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-09/race-the-web/cve-2026-71537.json`.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.6 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.3 s |
| v1.5.6 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.5 s |
| v1.5.7 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.7 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.5.7 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | sequential | more than one distinct response | - | 0/5 (0%-43%) |
| v1.5.6 (vulnerable) | sequential | more successes than allowed | - | 5/5 (57%-100%) |
| v1.5.6 (vulnerable) | concurrency 2 | more than one distinct response | 0/50 (0%-7%) | - |
| v1.5.6 (vulnerable) | concurrency 2 | more successes than allowed | 50/50 (93%-100%) | - |
| v1.5.6 (vulnerable) | concurrency 5 | more than one distinct response | 0/50 (0%-7%) | - |
| v1.5.6 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| v1.5.7 (patched) | sequential | more than one distinct response | - | 0/5 (0%-43%) |
| v1.5.7 (patched) | sequential | more successes than allowed | - | 5/5 (57%-100%) |
| v1.5.7 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.5.7 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| v1.5.7 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| v1.5.7 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

Rerun after the invariant began summing the user's credit rows and the guard began requiring a refund (commit ee1b6f0). The first run, `bench/results/2026-12-05/race-the-web/cve-2026-71537.json`, checked each credit row on its own; every count is the same as here.

### snipe-it-cve-2026-86744: Asset checkout double-count

Snipe-IT, GHSA-h992-9438-26v8. Sender: Race The Web 2.0.1. 2026-12-08, commit 9634f97. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v8.6.3 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v8.6.3 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 1.3 s |
| v8.6.3 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 1.4 s |
| v8.7.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v8.7.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v8.7.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| v8.6.3 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v8.6.3 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v8.6.3 (vulnerable) | concurrency 2 | more than one distinct response | 0/50 (0%-7%) | - |
| v8.6.3 (vulnerable) | concurrency 2 | more successes than allowed | 50/50 (93%-100%) | - |
| v8.6.3 (vulnerable) | concurrency 5 | more than one distinct response | 0/50 (0%-7%) | - |
| v8.6.3 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| v8.7.0 (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| v8.7.0 (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| v8.7.0 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| v8.7.0 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| v8.7.0 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| v8.7.0 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

### avideo-cve-2026-34368: Wallet transfer double-spend

AVideo, GHSA-h54m-c522-h6qr. Sender: Race The Web 2.0.1. 2026-12-08, commit 9634f97. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 1.1 s |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 1.2 s |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 2 | more than one distinct response | 0/50 (0%-7%) | - |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 2 | more successes than allowed | 50/50 (93%-100%) | - |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 5 | more than one distinct response | 0/50 (0%-7%) | - |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

### cloudreve-cve-2026-77633: Storage quota TOCTOU bypass

Cloudreve, GHSA-xj3h-wwxq-gfcj. Sender: Race The Web 2.0.1. 2026-12-08, commit 9634f97. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 4.17.0 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.17.0 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 0.9 s |
| 4.17.0 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 0.9 s |
| 4.18.0 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.18.0 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 4.18.0 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| 4.17.0 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 4.17.0 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 4.17.0 (vulnerable) | concurrency 2 | more than one distinct response | 50/50 (93%-100%) | - |
| 4.17.0 (vulnerable) | concurrency 2 | more successes than allowed | 50/50 (93%-100%) | - |
| 4.17.0 (vulnerable) | concurrency 5 | more than one distinct response | 50/50 (93%-100%) | - |
| 4.17.0 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| 4.18.0 (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 4.18.0 (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 4.18.0 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| 4.18.0 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| 4.18.0 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| 4.18.0 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

### filament-cve-2026-48505: MFA recovery code reuse

Filament, GHSA-mc5j-f6wx-h9qh. Sender: Race The Web 2.0.1. 2026-12-08, commit 9634f97. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| 4.11.4 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.11.4 (vulnerable) | concurrency 2 | 49/50 | 98% | 90%-100% | 0 | 2.4 s |
| 4.11.4 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.5 s |
| 4.11.5 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| 4.11.5 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| 4.11.5 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

Response-only detectors, scored against the invariant:

| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |
| --- | --- | --- | --- | --- |
| 4.11.4 (vulnerable) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 4.11.4 (vulnerable) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 4.11.4 (vulnerable) | concurrency 2 | more than one distinct response | 0/49 (0%-7%) | 1/1 (21%-100%) |
| 4.11.4 (vulnerable) | concurrency 2 | more successes than allowed | 49/49 (93%-100%) | 0/1 (0%-79%) |
| 4.11.4 (vulnerable) | concurrency 5 | more than one distinct response | 4/50 (3%-19%) | - |
| 4.11.4 (vulnerable) | concurrency 5 | more successes than allowed | 50/50 (93%-100%) | - |
| 4.11.5 (patched) | sequential | more than one distinct response | - | 5/5 (57%-100%) |
| 4.11.5 (patched) | sequential | more successes than allowed | - | 0/5 (0%-43%) |
| 4.11.5 (patched) | concurrency 2 | more than one distinct response | - | 50/50 (93%-100%) |
| 4.11.5 (patched) | concurrency 2 | more successes than allowed | - | 0/50 (0%-7%) |
| 4.11.5 (patched) | concurrency 5 | more than one distinct response | - | 50/50 (93%-100%) |
| 4.11.5 (patched) | concurrency 5 | more successes than allowed | - | 0/50 (0%-7%) |

## Results: Schemathesis

Harness `bench/baselines/schemathesis/run.mjs`. Generated with `report.mjs` from
`bench/results/2026-12-06/schemathesis/`. The first full attempt on Pterodactyl
stopped with exit 2 when a warm-up request met a connection the app had closed
while idle; warm-up now ignores failed requests and the run was repeated from
the start. The first run on AVideo stopped in round 2 the same way: a round's
login met a keep-alive connection Apache had closed, and `fetch` cannot replay a
POST. The harness now retries a round's login up to twice on that transport
error (anything else still stops the run), the retry fired during the full run
too, and the run was repeated from the start. The four newer cases are in
`bench/results/2026-12-09/schemathesis/`.

### pterodactyl-cve-2025-69198: Server allocation limit

Pterodactyl panel, GHSA-jw2v-cq5x-q68g. Tool: Schemathesis 4.35.0. 2026-12-06, commit 4fd3c79. 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1.11.11 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 8 | 1 | 20/20 | 0/0 |
| v1.11.11 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 21 | 1 | 20/20 | 0/0 |
| v1.12.0 (patched) | stateful | 0/20 | 0% | 0%-16% | 19/20 | 183 | 1 | 13/20 | 0/0 |
| v1.12.0 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 200 | 1 | 20/20 | 0/0 |

Rounds where the tool reported errors of its own (not findings): v1.11.11 (vulnerable) parallel 1/20.

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| v1.11.11 (vulnerable) | stateful | ST202 Schema-valid request rejected (20/20) |
| v1.11.11 (vulnerable) | parallel | ST202 Schema-valid request rejected (20/20); ST204 Wrong response to undeclared method (20/20) |
| v1.12.0 (patched) | stateful | ST202 Schema-valid request rejected (13/20) |
| v1.12.0 (patched) | parallel | ST204 Wrong response to undeclared method (20/20); ST202 Schema-valid request rejected (13/20) |

### paymenter-cve-2026-55219: Credit double-spend

Paymenter, GHSA-pgcq-8grm-5rx9. Tool: Schemathesis 4.35.0. 2026-12-06, commit 4fd3c79. 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1.5.4 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 241 | 2 | 20/20 | 0/0 |
| v1.5.4 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 261 | 2 | 20/20 | 0/0 |
| v1.5.5 (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 241 | 2 | 20/20 | 0/0 |
| v1.5.5 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 261 | 3 | 20/20 | 0/0 |

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| v1.5.4 (vulnerable) | stateful | ST201 Schema-violating request accepted (20/20) |
| v1.5.4 (vulnerable) | parallel | ST201 Schema-violating request accepted (20/20) |
| v1.5.5 (patched) | stateful | ST201 Schema-violating request accepted (20/20) |
| v1.5.5 (patched) | parallel | ST201 Schema-violating request accepted (20/20) |

### paymenter-cve-2026-71537: Downgrade refund

Paymenter, GHSA-5gmm-hjfj-8ff7. Tool: Schemathesis 4.35.0. 2026-12-08, commit ee1b6f0. 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2. Result file `bench/results/2026-12-09/schemathesis/cve-2026-71537.json`.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 249 | 3 | 20/20 | 0/0 |
| v1.5.6 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 262 | 2 | 20/20 | 0/0 |
| v1.5.7 (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 249 | 2 | 20/20 | 0/0 |
| v1.5.7 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 262 | 2 | 20/20 | 0/0 |

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| v1.5.6 (vulnerable) | stateful | ST201 Schema-violating request accepted (20/20) |
| v1.5.6 (vulnerable) | parallel | ST201 Schema-violating request accepted (20/20) |
| v1.5.7 (patched) | stateful | ST201 Schema-violating request accepted (20/20) |
| v1.5.7 (patched) | parallel | ST201 Schema-violating request accepted (20/20) |

Rerun after the invariant began summing the user's credit rows and the guard began requiring a refund (commit ee1b6f0). The first run, `bench/results/2026-12-06/schemathesis/cve-2026-71537.json`, checked each credit row on its own; every count is the same as here.

### snipe-it-cve-2026-86744: Asset checkout double-count

Snipe-IT, GHSA-h992-9438-26v8. Tool: Schemathesis 4.35.0. 2026-12-08, commit 9634f97 (uncommitted changes). 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v8.6.3 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 227 | 2 | 20/20 | 0/0 |
| v8.6.3 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 298 | 2 | 20/20 | 0/0 |
| v8.7.0 (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 227 | 2 | 20/20 | 0/0 |
| v8.7.0 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 298 | 3 | 20/20 | 0/0 |

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| v8.6.3 (vulnerable) | stateful | ST201 Schema-violating request accepted (20/20); ST202 Schema-valid request rejected (12/20) |
| v8.6.3 (vulnerable) | parallel | ST201 Schema-violating request accepted (20/20); ST202 Schema-valid request rejected (14/20) |
| v8.7.0 (patched) | stateful | ST201 Schema-violating request accepted (20/20); ST202 Schema-valid request rejected (12/20) |
| v8.7.0 (patched) | parallel | ST201 Schema-violating request accepted (20/20); ST202 Schema-valid request rejected (14/20) |

### avideo-cve-2026-34368: Wallet transfer double-spend

AVideo, GHSA-h54m-c522-h6qr. Tool: Schemathesis 4.35.0. 2026-12-08, commit 783c849 (uncommitted changes). 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 181 | 2 | 20/20 | 0/0 |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 272 | 2 | 20/20 | 0/0 |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 181 | 2 | 20/20 | 0/0 |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 272 | 2 | 20/20 | 0/0 |

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | stateful | ST201 Schema-violating request accepted (20/20) |
| 6e8a673eed07be5628d0b60fbfabd171f3ce74c9 (vulnerable) | parallel | ST201 Schema-violating request accepted (20/20) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | stateful | ST201 Schema-violating request accepted (20/20) |
| 34132ad5159784bfc7ba0d7634bb5c79b769202d (patched) | parallel | ST201 Schema-violating request accepted (20/20) |

### cloudreve-cve-2026-77633: Storage quota TOCTOU bypass

Cloudreve, GHSA-xj3h-wwxq-gfcj. Tool: Schemathesis 4.35.0. 2026-12-08, commit 783c849 (uncommitted changes). 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4.17.0 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 365 | 3 | 20/20 | 0/0 |
| 4.17.0 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 412 | 2 | 20/20 | 0/0 |
| 4.18.0 (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 361 | 3 | 20/20 | 0/0 |
| 4.18.0 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 412 | 3 | 20/20 | 0/0 |

Rounds where the tool reported errors of its own (not findings): 4.17.0 (vulnerable) stateful 1/20; 4.17.0 (vulnerable) parallel 1/20; 4.18.0 (patched) stateful 1/20; 4.18.0 (patched) parallel 1/20.

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| 4.17.0 (vulnerable) | stateful | ST401 API accepts requests without authentication (20/20); ST201 Schema-violating request accepted (20/20) |
| 4.17.0 (vulnerable) | parallel | ST401 API accepts requests without authentication (20/20); ST201 Schema-violating request accepted (20/20) |
| 4.18.0 (patched) | stateful | ST401 API accepts requests without authentication (20/20); ST201 Schema-violating request accepted (20/20) |
| 4.18.0 (patched) | parallel | ST401 API accepts requests without authentication (20/20); ST201 Schema-violating request accepted (20/20) |

### filament-cve-2026-48505: MFA recovery code reuse

Filament, GHSA-mc5j-f6wx-h9qh. Tool: Schemathesis 4.35.0. 2026-12-08, commit 783c849 (uncommitted changes). 20 rounds per configuration, --max-examples 30, `parallel` is --workers 5, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4.11.4 (vulnerable) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 12 | 1 | 20/20 | 0/0 |
| 4.11.4 (vulnerable) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 23 | 1 | 20/20 | 0/0 |
| 4.11.5 (patched) | stateful | 0/20 | 0% | 0%-16% | 20/20 | 12 | 1 | 20/20 | 0/0 |
| 4.11.5 (patched) | parallel | 0/20 | 0% | 0%-16% | 20/20 | 23 | 1 | 20/20 | 0/0 |

What the tool reported, in how many rounds:

| Version | Configuration | Failures |
| --- | --- | --- |
| 4.11.4 (vulnerable) | stateful | ST202 Schema-valid request rejected (20/20); ST201 Schema-violating request accepted (19/20) |
| 4.11.4 (vulnerable) | parallel | ST202 Schema-valid request rejected (20/20); ST201 Schema-violating request accepted (20/20) |
| 4.11.5 (patched) | stateful | ST202 Schema-valid request rejected (20/20); ST201 Schema-violating request accepted (19/20) |
| 4.11.5 (patched) | parallel | ST202 Schema-valid request rejected (20/20); ST201 Schema-violating request accepted (20/20) |

## Reading the results

- On all seven cases the vulnerable version breaks the invariant in 90% to 100%
  of rounds under concurrency, the sequential control and the patched version
  never do (the interval for 0/50 is 0% to 7%), and one request failed in 5,040
  (Snipe-IT, see its table). The difference between versions is the race, not a
  broken harness.
- Snipe-IT, AVideo, Cloudreve and Filament are wide-window cases: Snipe-IT,
  Cloudreve and Filament broke 50/50 at both concurrencies (and Snipe-IT's
  first smoke run let all 5 requests through, `checkout_counter` 5), and
  AVideo broke 50/50 at concurrency 2 and 48/50 at concurrency 5 (20/20 in the
  c5 probe). None counts as a narrow-window case (<20% at c5). Both baselines ran on them
  too, see below.
- The Pterodactyl race has the narrowest window (one check, one lookup query,
  one update) and the lowest rates, 90% and 92%; the other six cases broke in
  96% to 100% of rounds. The intervals overlap (79% to 96% against 87% to
  100%), so a narrower window costs a few rounds here, and nothing more.
- Rates depend on the machine and on how warm the app is. Pterodactyl runs
  without a warm-up gave 43/50 and 47/50 at concurrency 2, and lost their first
  rounds to a cold start. Compare numbers only between runs of the same
  protocol, and read them with their interval.
- The plain-requests baseline already knows the rule: someone had to write the
  invariant and the guard.

Race The Web (50 rounds per concurrency; the plain runs were made a day earlier,
so this is not a same-run comparison):

- **It triggers all three races.** At concurrency 5 it breaks the invariant in
  47/50, 50/50 and 50/50 rounds (Pterodactyl, credit, downgrade); the patched
  versions stay at 0/50 and no request failed. At concurrency 2 it matches the
  plain sender on Pterodactyl (45/50 against 45/50) and on the downgrade (50/50;
  the plain rerun got 48/50),
  but gets 25/50 (95% CI 37% to 63%) on the credit case, where the plain sender
  got 50/50. Its requests each go out on their own connection and nothing
  releases them together; whether that, or the credit case sending its two
  requests to two different invoices, explains the gap was not isolated.
- **What it reports on its own does not decide anything.** `diff` (more than one
  distinct response) flagged every concurrent round of every patched version,
  300 out of 300, because even a correct app answers the winner and the loser
  differently. On the downgrade case it points the wrong way: all 100 broken
  rounds of v1.5.6 returned the same redirect, so it flagged none of them, and
  flagged all 100 concurrent rounds of the patched version.
- **Only a rule about the app separates the versions, and someone has to write
  it.** `excess` (more "accepted" responses than the case allows) flagged
  every broken round and none of the 100 patched concurrent rounds in each
  case. It is still not a verdict: on the downgrade case a refusal redirects
  too, so it also fires on all 5 sequential rounds of both versions, where
  nothing is wrong. On Pterodactyl at concurrency 2 it flagged 2 held rounds
  where both requests got a 200 with identical bodies (not investigated).
- The first version of the detector table scored only concurrent rounds. The
  downgrade case has no held concurrent round on the vulnerable version, so
  `excess` looked perfect; the sequential control was added to the scoring after
  seeing that. The detectors themselves were not changed.
Race The Web on the other four cases (50 rounds per concurrency; the plain runs
were made separately, so this is not a same-run comparison):

- **It triggers all four races and keeps up with the plain sender.** At
  concurrency 5 it broke the invariant in 50/50 rounds on Snipe-IT, AVideo,
  Cloudreve and Filament; at concurrency 2 in 50/50, 50/50, 50/50 and 49/50. The
  patched versions stayed at 0/50, the sequential controls at 0/5, and no
  request failed. The plain sender got 48/50 on AVideo at concurrency 5 (here
  50/50) and the same elsewhere; the gap seen on the credit case did not repeat.
- **`excess` again separates the versions, `diff` again does not.** `excess` flagged
  every broken round (49/49 at concurrency 2 on Filament, 50/50 in the other
  cells) and none of the 400 concurrent rounds of the patched versions. `diff`
  flagged all 400 of those patched rounds (winner and loser answer differently),
  and missed the break on Snipe-IT and AVideo (0/50 in every cell: both accepted
  requests got the same reply) and on Filament (0/49 at concurrency 2, 4/50 at
  concurrency 5); only on Cloudreve did it catch 50/50. It also flags all 5
  sequential rounds of the four vulnerable versions, where nothing is wrong.

Schemathesis (20 rounds per configuration, 12 configurations on the first three
cases; the other four follow after these bullets):

- **It never made the invariant break.** 0/20 in every cell, 95% CI 0% to 16%,
  on the vulnerable and the patched versions alike; plain concurrent requests
  broke the same cases in 90% to 100% of rounds. It did reach the action: the
  guard held in 239 of the 240 rounds (the exception is one round on the patched
  Pterodactyl).
- **On Pterodactyl it never had two successful requests in flight together.** On
  the vulnerable version it assigned an allocation 29 times in 20 stateful rounds
  and 27 times in 20 parallel rounds, about once per round, and every later
  request got a 400 (limit reached). On the patched version nearly all of its
  requests got a 429 (3,572 and 3,887 over 20 rounds), the throttle added by the
  fix. The race needs two assignments at once while one slot is left.
- **On Paymenter requests did overlap** (2 or 3 in flight in every cell, though
  every reply is a 200, so this doesn't show accepted payments) and sent about
  250 requests per round, yet never two inside the one window per round. Why was
  not investigated.
- **What it flagged carries no signal.** It reported a failure in 233 of 240
  rounds, at the same rate on both versions (the fewer flags, 13/20, are on the
  patched Pterodactyl in the stateful configuration). All of them are
  conformance findings: a mutated request accepted (ST201), a valid request
  rejected (ST202; in the exploratory run this was the app's correct "limit has
  been reached" refusal), a wrong reply to an undeclared TRACE (ST204). None is
  about the race.
- The cost of getting here was not small: 97 lines of hand-written description
  for Pterodactyl, a shared 41 lines for Paymenter, and the Livewire calls could
  only be chained through a self-link. Limits of this measurement: one budget
  (30 examples, the default checks), a description that already pins the
  fixtures, and no `st fuzz` (its multi-step scenario mode) or larger budgets.
  0/20 says this setup did not trigger the races, not that no setup can.

Schemathesis on the other four cases (16 configurations):

- **It never made the invariant break there either.** 0/20 in every cell, 95% CI
  0% to 16%, on the vulnerable and the patched versions alike. The guard held in
  all 320 rounds, so it did reach the action (559 of 560 rounds over the seven
  cases).
- **On Snipe-IT, AVideo and Cloudreve its requests overlapped** (2 or 3
  successes in flight together in every cell, 181 to 412 target requests per
  round), but every reply there is an HTTP 200, refusals included, so this shows
  overlap, not two accepted requests. The invariant still never broke.
- **On Filament it landed exactly one login per round**: 20 `200`s per cell and
  every other request a `419` (223 of 243 in the stateful cells, 446 of 466 in
  the parallel ones). The first login regenerates the session its pinned cookie
  belongs to, so the rest carry a stale token and never reach the recovery-code
  check; at most one successful request was in flight at a time.
- **What it flagged again carries no signal.** A failure in 320 of 320 rounds,
  the same on both versions: ST201 and ST202 on Snipe-IT and Filament, ST201 on
  AVideo, ST401 ("API accepts requests without authentication") and ST201 on
  Cloudreve. That is 553 flagged rounds of 560 over the seven cases. The ST401
  finding on Cloudreve was not investigated.
- **The "rounds with effect" of AVideo are not proven.** The runner read an
  untouched balance, `0.0000000000`, as an effect, and the result file doesn't
  keep the balance. The check is fixed, but these 80 rounds were not rerun. The
  main runner's AVideo rounds are not affected: each had an accepted transfer.
- On Cloudreve, one request per cell got no response and the tool counted one
  error in that round (a different round in each cell; not investigated).

Side by side, on these seven cases: many identical requests at once, whether
from plain `fetch` or from Race The Web, trigger the races; a tool that builds
call sequences from a description does not; and none of the three decides
without someone writing the rule.

- None of this is a conclusion for gate 1 yet. There are seven cases and both
  baselines ran on all of them. None has a window much narrower than a few
  milliseconds (none broke in under 20% of rounds at concurrency 5), and all of
  them turned out to be races that a plain concurrent test already breaks, so
  they say little about harder ones. The go/no-go rule is not written yet.

## Files

- `bench/runner`: `run.mjs` (protocol and report), `report.mjs` (markdown
  tables from result files), `lib/` (stack, SQL placeholders, statistics, the
  plain `node` sender)
- `bench/baselines/race-the-web`: `tool.json` (the pin), `install.mjs`
  (verified download into the git-ignored `bench/tools/`), `sender.mjs`
- `bench/baselines/schemathesis`: `tool.json` (the pin, by image digest),
  `install.mjs` (pulls it), `run.mjs` (the harness); each case has a
  `schemathesis.mjs` with its OpenAPI description
- `bench/paymenter`: `compose.yml`, `lib/livewire.mjs` (Livewire client),
  `cases/cve-2026-55219`, `cases/cve-2026-71537`
- `bench/pterodactyl`: `compose.yml` (panel, MariaDB, Redis), `Dockerfile`,
  `cases/cve-2025-69198`
- `bench/snipe-it`: `compose.yml` (app, MariaDB), `cases/cve-2026-86744`
- `bench/avideo`: `compose.yml` (app, MariaDB), `Dockerfile`, `bootstrap.php`,
  `entrypoint.sh`, `bench-health.php`, `cases/cve-2026-34368`
- `bench/cloudreve`: `compose.yml` (official image by tag, MariaDB),
  `cases/cve-2026-77633` (seed is plain SQL, no app-side script)
- `bench/filament`: `compose.yml` (app built from source, MariaDB),
  `Dockerfile`, `app/` (`AdminPanelProvider.php`, `User.php`, the MFA-columns
  migration), `entrypoint.sh`, `cases/cve-2026-48505`
- `bench/results`: result files, one folder per day
