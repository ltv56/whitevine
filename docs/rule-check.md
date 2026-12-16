# Rule checker: first trial

The rule checker in `src/` runs an app's business rules against a local copy of it, as two users, one by one and at
once. Each rule comes back `PASS`, `FAIL` or `INCONCLUSIVE`. It reads results through the app's own API.

```sh
node examples/refund/app.mjs
node src/cli.mjs examples/refund/rules.mjs --base http://127.0.0.1:4100
node --test test/
```

Exit 0 means every rule passed, 1 that one failed, 2 that something could not be checked.

## Is it better than writing tests?

Not on this trial. A coding agent was given the correct sample app and the three rules, and wrote ordinary integration
tests without seeing the broken versions. Both were then run on the same apps (2026-12-16).

| | Rule checker | Integration tests |
| --- | ---: | ---: |
| Broken apps missed, of 10 | 0 | 0 |
| False alarms on the correct app, of 20 runs | 0 | 0 |
| Lines to write for this app | 60 | 285 |
| Seconds per run | 6.9 | 16.6 |

The bar was set before the run: miss at most one broken app, and at least three fewer than the integration tests. The
second part was not met, so this trial gives no reason to use the checker for catching these mistakes.

The checker also called all five broken setups inconclusive (failed login, app down, no order, every refund refused,
requests that did not overlap).

## Limits

- One small app, one set of tests, one run per broken app. The same author wrote the broken apps and the checker.
- The prompt named all three rules, including the one about simultaneous requests. It says nothing about what tests
  look like when nobody names the rules.
- The line and time counts had no bar set beforehand. The integration tests cover more cases than the rules file.
- A save that comes more than 500 ms after the last change is missed. Overlap is measured on the sending side only.

Numbers: [eval/results/2026-12-16.json](../eval/results/2026-12-16.json). Run it again with
`node eval/compare.mjs eval/integration.test.mjs --out <file>` (about 12 minutes).
