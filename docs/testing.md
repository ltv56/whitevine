# Bench: Paymenter

Two real Paymenter race conditions (CWE-362), reproduced against the vulnerable
and the patched release. This is the gate-1 question from the spec: does a
plain baseline (fire concurrent requests, check an invariant in SQL, no proxy,
no injected delay) already catch real business-logic races?

Requires Docker. Everything runs from `bench/paymenter`. Each round seeds a
fresh user, so rounds don't share state and the database is not reset.

| | CVE-2026-55219 | CVE-2026-71537 |
| --- | --- | --- |
| Advisory | [GHSA-pgcq-8grm-5rx9](https://github.com/advisories/GHSA-pgcq-8grm-5rx9) | [GHSA-5gmm-hjfj-8ff7](https://github.com/advisories/GHSA-5gmm-hjfj-8ff7) |
| Bug | `payWithCredit()` calls `lockForUpdate()` outside a transaction, so the lock does nothing on MySQL/MariaDB | `doUpgrade()` checks for a pending upgrade, then refunds credit, with no transaction or lock |
| Impact | credit that covers one invoice pays several | one downgrade refunds credit several times |
| Vulnerable / patched | v1.5.4 / v1.5.5 | v1.5.6 / v1.5.7 |
| Run | `ROUNDS=50 bash bench.sh` | `ROUNDS=30 bash bench-downgrade.sh` |

Both scripts start a fresh MariaDB + Paymenter stack per version, run a
sequential control (5 rounds), then concurrency 2 and 5. A run exits 1 when the
invariant breaks, 2 when the harness itself fails. If nothing was paid or
downgraded in a round, the harness fails instead of reporting "safe".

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

## Reading the results

0 failed HTTP requests in every run, so the difference between versions is the
race, not a broken harness. No delay injection was needed for either bug.

This is two data points for gate 1, not its conclusion: both races have a wide
window. Still open is whether a plain baseline misses races with a narrower
window, which is what the delay-injecting proxy is for.

## Files

- `compose.yml`: app + MariaDB, shared by both benches
- `seed.php`, `run.mjs`, `bench.sh`: CVE-2026-55219
- `seed-downgrade.php`, `run-downgrade.mjs`, `bench-downgrade.sh`: CVE-2026-71537
