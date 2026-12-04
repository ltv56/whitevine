# Bench: real race conditions

Three real race conditions (CWE-362), two in Paymenter and one in Pterodactyl,
reproduced against the vulnerable and the patched release. This is the gate-1
question from the spec: does a plain baseline (fire concurrent requests, check
an invariant in SQL, no proxy, no injected delay) already catch real
business-logic races?

Requires Docker. Paymenter runs from `bench/paymenter`, Pterodactyl from
`bench/pterodactyl`. Each round seeds fresh rows, so rounds don't share state
and the database is not reset.

| | CVE-2026-55219 | CVE-2026-71537 | CVE-2025-69198 |
| --- | --- | --- | --- |
| App | Paymenter | Paymenter | Pterodactyl panel |
| Advisory | [GHSA-pgcq-8grm-5rx9](https://github.com/advisories/GHSA-pgcq-8grm-5rx9) | [GHSA-5gmm-hjfj-8ff7](https://github.com/advisories/GHSA-5gmm-hjfj-8ff7) | [GHSA-jw2v-cq5x-q68g](https://github.com/advisories/GHSA-jw2v-cq5x-q68g) |
| Bug | `payWithCredit()` calls `lockForUpdate()` outside a transaction, so the lock does nothing on MySQL/MariaDB | `doUpgrade()` checks for a pending upgrade, then refunds credit, with no transaction or lock | the allocation endpoint checks `count() >= allocation_limit`, then looks up and assigns a free allocation, with no lock |
| Impact | credit that covers one invoice pays several | one downgrade refunds credit several times | a server gets more allocations than its limit |
| Vulnerable / patched | v1.5.4 / v1.5.5 | v1.5.6 / v1.5.7 | v1.11.11 / v1.12.0 |
| Run | `ROUNDS=50 bash bench.sh` | `ROUNDS=30 bash bench-downgrade.sh` | `ROUNDS=50 bash bench.sh` |

The scripts start a fresh MariaDB + app stack per version, run a sequential
control (5 rounds), then concurrency 2 and 5. A run exits 1 when the invariant
breaks, 2 when the harness itself fails. If nothing was paid, downgraded or
allocated in a round, the harness fails instead of reporting "safe".

## CVE-2026-55219: credit double-spend

Seeds a user with 100 credit and two $100 invoices, logs in through Livewire and
calls `processPayment` (`selectedMethod: credit`) on both invoices at once.

Invariant (no rows = holds):

```sql
SELECT i.user_id, SUM(t.amount) AS spent
FROM invoice_transactions t JOIN invoices i ON i.id = t.invoice_id
WHERE i.user_id = ? AND t.is_credit_transaction = 1 AND t.status = 'succeeded'
GROUP BY i.user_id
HAVING SUM(t.amount) > 100
```

Result (2026-12-03, this machine):

| Version | Sequential | Concurrency 2 | Concurrency 5 |
| --- | --- | --- | --- |
| v1.5.4 (vulnerable) | 0/5 broken | 49/50 broken | 50/50 broken |
| v1.5.5 (patched) | 0/5 broken | 0/50 broken | 0/50 broken |

## CVE-2026-71537: downgrade refund

Seeds an active service on a $20 plan with a $5 plan as downgrade target, 15
days left of a 30 day cycle, so one downgrade refunds (20 - 5) * 15 / 30 = 7.5.
Calls `doUpgrade` on the upgrade page N times at once, with `upgrade` set to the
cheaper product.

Invariant (no rows = holds): the credit never exceeds one refund.

```sql
SELECT user_id, amount FROM credits WHERE user_id = ? AND amount > 7.5
```

Result (2026-12-04, this machine):

| Version | Sequential | Concurrency 2 | Concurrency 5 |
| --- | --- | --- | --- |
| v1.5.6 (vulnerable) | 0/5 broken | 30/30 broken | 30/30 broken |
| v1.5.7 (patched) | 0/5 broken | 0/30 broken | 0/30 broken |

In a broken round the credit is 15.00 (two refunds).

## CVE-2025-69198: server allocation limit

Seeds a user, a node with 30 free allocations, and a server that may hold 2
allocations and already holds 1 (its primary), so exactly one more is allowed.
Calls `POST /api/client/servers/{uuid}/network/allocations` N times at once with
the user's client API key. Every round gets a fresh server, so the per-server
throttle that v1.12.0 added (2 requests a minute) never carries over.

Invariant (no rows = holds): a server never holds more allocations than its limit.

```sql
SELECT s.id, COUNT(a.id), s.allocation_limit
FROM servers s JOIN allocations a ON a.server_id = s.id
WHERE s.id = ?
GROUP BY s.id, s.allocation_limit
HAVING COUNT(a.id) > s.allocation_limit
```

Result (2026-12-04, this machine):

| Version | Sequential | Concurrency 2 | Concurrency 5 |
| --- | --- | --- | --- |
| v1.11.11 (vulnerable) | 0/5 broken | 47/50 broken | 48/50 broken |
| v1.12.0 (patched) | 0/5 broken | 0/50 broken | 0/50 broken |

- Another full run of the vulnerable version gave 43/50 and 49/50, so expect a
  few rounds either way.
- A round that misses the race looks like a correct limit (one 200, the rest
  400). In one round both requests got 200 but picked the same free allocation,
  so the race hit and the invariant still held.
- v1.12.0 adds a lock and a throttle. At concurrency 2 the throttle never fires,
  so that column tests the lock alone. At concurrency 5 it rejects 1 to 3
  requests per round with 429, which the harness counts as expected.
- `Dockerfile` adds the `mysql` client to the panel image: v1.12.0 loads a
  schema dump with it, and the stock image doesn't ship one.
- The backup and database endpoints have the same bug but need a Wings daemon or
  a database host, so they are not benched. In v1.12.0 their lock was a query
  builder that never ran (fixed later in PR #5613).

## Reading the results

0 failed HTTP requests in every run, so the difference between versions is the
race, not a broken harness. No delay injection was needed for any of the bugs.

This is three data points for gate 1, not its conclusion. The Pterodactyl race
has the narrowest window of the three (one check, one lookup query, one update,
a few milliseconds in PHP) and a plain baseline still broke it in 86% to 94% of
rounds at concurrency 2 (43/50 and 47/50 in two full runs), a little less
reliably than the Paymenter races. A narrower window cost rounds, not
detection. Still open is whether a plain
baseline misses a window much narrower than that, which is what the
delay-injecting proxy is for.

## Files

`bench/paymenter`:

- `compose.yml`: app + MariaDB, shared by both Paymenter benches
- `seed.php`, `run.mjs`, `bench.sh`: CVE-2026-55219
- `seed-downgrade.php`, `run-downgrade.mjs`, `bench-downgrade.sh`: CVE-2026-71537

`bench/pterodactyl`:

- `compose.yml`: panel + MariaDB + Redis
- `seed.php`, `run.mjs`, `bench.sh`: CVE-2025-69198
