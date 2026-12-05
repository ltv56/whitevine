# Bench: real race conditions

Real race conditions (CWE-362) from published advisories, run against the
vulnerable and the patched release of each app. This is the gate-1 question
from the spec: do existing approaches already catch real business-logic races?
Two baselines are measured so far: the plainest one (fire concurrent requests,
check a business rule in SQL afterwards, no proxy, no injected delay) and Race
The Web.

Requires Docker and Node 20.11 or newer (developed on Node 26, nothing else
tried). A stack takes about 1.5 GB of RAM; the runner starts one at a time and
removes it when it finishes.

## Run a case

```sh
node bench/runner/run.mjs bench/pterodactyl/cases/cve-2025-69198 --out bench/results/2026-12-04/cve-2025-69198.json
node bench/runner/report.mjs bench/results/2026-12-04/*.json

node bench/runner/run.mjs bench/pterodactyl/cases/cve-2025-69198 --sender race-the-web --out bench/results/2026-12-05/race-the-web/cve-2025-69198.json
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

`compose.yml` mounts `./cases` into the app container, so seeds need no
per-case mount.

## Cases

| | CVE-2026-55219 | CVE-2026-71537 | CVE-2025-69198 |
| --- | --- | --- | --- |
| App | Paymenter | Paymenter | Pterodactyl panel |
| Advisory | [GHSA-pgcq-8grm-5rx9](https://github.com/advisories/GHSA-pgcq-8grm-5rx9) | [GHSA-5gmm-hjfj-8ff7](https://github.com/advisories/GHSA-5gmm-hjfj-8ff7) | [GHSA-jw2v-cq5x-q68g](https://github.com/advisories/GHSA-jw2v-cq5x-q68g) |
| Bug | `payWithCredit()` calls `lockForUpdate()` outside a transaction, so the lock does nothing on MySQL/MariaDB | `doUpgrade()` checks for a pending upgrade, then refunds credit, with no transaction or lock | the allocation endpoint checks `count() >= allocation_limit`, then looks up and assigns a free allocation, with no lock |
| Impact | credit that covers one invoice pays several | one downgrade refunds credit several times | a server gets more allocations than its limit |
| Vulnerable / patched | v1.5.4 / v1.5.5 | v1.5.6 / v1.5.7 | v1.11.11 / v1.12.0 |
| Case folder | `bench/paymenter/cases/cve-2026-55219` | `bench/paymenter/cases/cve-2026-71537` | `bench/pterodactyl/cases/cve-2025-69198` |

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

```sql
SELECT user_id, amount FROM credits WHERE user_id = {userId} AND amount > {refund}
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

## Results: plain concurrent requests

Sender `node`. Generated with `report.mjs` from `bench/results/2026-12-04/`.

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

Paymenter, GHSA-5gmm-hjfj-8ff7. 2026-12-04, commit df8bc2b. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.6 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.1 s |
| v1.5.6 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.6 s |
| v1.5.7 (patched) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.7 (patched) | concurrency 2 | 0/50 | 0% | 0%-7% | 0 | - |
| v1.5.7 (patched) | concurrency 5 | 0/50 | 0% | 0%-7% | 0 | - |

## Results: Race The Web

Sender `race-the-web`. Generated with `report.mjs` from
`bench/results/2026-12-05/race-the-web/`. The detector tables score what can be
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

Paymenter, GHSA-5gmm-hjfj-8ff7. Sender: Race The Web 2.0.1. 2026-12-05, commit d01a5af. 5 sequential rounds, 50 rounds per concurrency, 6s warm-up. Windows_NT 10.0.26300 x64, 16 CPUs, 16 GB, Docker 29.9.2.

| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |
| --- | --- | --- | --- | --- | --- | --- |
| v1.5.6 (vulnerable) | sequential | 0/5 | 0% | 0%-43% | 0 | - |
| v1.5.6 (vulnerable) | concurrency 2 | 50/50 | 100% | 93%-100% | 0 | 2.2 s |
| v1.5.6 (vulnerable) | concurrency 5 | 50/50 | 100% | 93%-100% | 0 | 2.0 s |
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

## Reading the results

- On all three cases the vulnerable version breaks the invariant in 90% to 100%
  of rounds under concurrency, the sequential control and the patched version
  never do (the interval for 0/50 is 0% to 7%), and no request failed. The
  difference between versions is the race, not a broken harness.
- The Pterodactyl race has the narrowest window (one check, one lookup query,
  one update) and the lowest rate, 90% and 92% against 100%. The intervals
  (79% to 96% against 93% to 100%) barely overlap, so a narrower window costs
  some rounds here, and nothing more.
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
  plain sender on Pterodactyl (45/50 against 45/50) and on the downgrade (50/50),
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
- None of this is a conclusion for gate 1 yet. Schemathesis stateful has not
  been run, no case has a window much narrower than a few milliseconds, and
  there are three cases.

## Files

- `bench/runner`: `run.mjs` (protocol and report), `report.mjs` (markdown
  tables from result files), `lib/` (stack, SQL placeholders, statistics, the
  plain `node` sender)
- `bench/baselines/race-the-web`: `tool.json` (the pin), `install.mjs`
  (verified download into the git-ignored `bench/tools/`), `sender.mjs`
- `bench/paymenter`: `compose.yml`, `lib/livewire.mjs` (Livewire client),
  `cases/cve-2026-55219`, `cases/cve-2026-71537`
- `bench/pterodactyl`: `compose.yml` (panel, MariaDB, Redis), `Dockerfile`,
  `cases/cve-2025-69198`
- `bench/results`: result files, one folder per day
