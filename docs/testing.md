# Bench: Paymenter CVE-2026-55219

Reproduces [GHSA-pgcq-8grm-5rx9](https://github.com/advisories/GHSA-pgcq-8grm-5rx9):
`payWithCredit()` locks the credit row with `lockForUpdate()` but, before
v1.5.5, outside a transaction, so the lock does nothing on MySQL/MariaDB. A
user with credit covering one invoice can pay several at once.

This is the gate-1 question from the spec: does a plain baseline (fire
concurrent requests, check an invariant in SQL, no proxy, no injected delay)
already catch this bug? Answer: yes, easily, at concurrency 2.

## Run it

Requires Docker.

```
cd bench/paymenter
ROUNDS=50 bash bench.sh
```

Pulls `ghcr.io/paymenter/paymenter:v1.5.4` (vulnerable) and `:v1.5.5`
(patched), runs each with MariaDB, seeds one user with 100 credit and two
$100 invoices, logs in via Livewire, pays both invoices through
`processPayment` (`selectedMethod: credit`), then checks:

```sql
SELECT user_id, SUM(amount) FROM invoice_transactions ... 
GROUP BY user_id HAVING SUM(amount) > 100
```

No rows = invariant holds. Each round reseeds with a fresh user (data is not
reset between rounds, by design: everything is scoped to one new user id).

## Result (2026-12-03, this machine)

| Version | Sequential | Concurrency 2 | Concurrency 5 |
| --- | --- | --- | --- |
| v1.5.4 (vulnerable) | 0/5 broken | 49/50 broken | 50/50 broken |
| v1.5.5 (patched) | 0/5 broken | 0/50 broken | 0/50 broken |

0 failed HTTP requests in every run, so the difference is the race, not a
broken harness. No delay injection was needed.

## Files

- `bench/paymenter/compose.yml` — app + MariaDB
- `bench/paymenter/seed.php` — runs inside the app container, creates one user + N invoices
- `bench/paymenter/run.mjs` — logs in, calls Livewire's `processPayment`, checks the invariant
- `bench/paymenter/bench.sh` — runs both versions, sequential + concurrent
