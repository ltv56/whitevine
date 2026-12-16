# Rule checker: two trials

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

## What if nobody names the rules?

That trial told the agent which rules to protect, so a second one did not. Three agents each got the correct app, minus
one comment that gave the third rule away, and were asked only to write integration tests for the API. The bar, again
set beforehand: go on if at least two of the three suites miss three or more of the ten broken apps.

| | Suite 1 | Suite 2 | Suite 3 |
| --- | ---: | ---: | ---: |
| Broken apps missed, of 10 | 0 | 0 | 0 |
| False alarms on the correct app, of 5 runs | 0 | 0 | 0 |
| Lines | 295 | 301 | 292 |
| Seconds per run | 1.9 | 5.3 | 6.1 |

All three tested ownership and simultaneous refunds unasked. The bar was not met, so work on the checker stops here.

## After the trials

Two code reviews then found ways for the checker to report a wrong result, such as a pass when the second user was never
signed in, or when a rule sent no requests. These are fixed, with a test for each. The fixed version was scored again: 0
of 10 broken apps missed, 0 false alarms in 20 runs, and all five broken setups inconclusive. It now takes 14.8 seconds
per run. The tables above show the version that was tried.

## Limits

- One small app in a single file, four test suites, one run per broken app. The same author wrote the broken apps and the
  checker. A large app, where the rules are harder to see in the code, was not tried.
- The agents had this project's instructions in their context, which mention race conditions. They were told to ignore
  them, but it may have helped.
- The line and time counts had no bar set beforehand. The integration tests cover more cases than the rules file.
- A save that comes more than 500 ms after the last change is missed. Overlap is measured on the sending side only.
- A server that handles requests one at a time never shows a race, and the checker can't see that from outside.
- Login cookies are not kept. The app has to accept a session in a request header.

Numbers: [eval/results/](../eval/results/). Run the first trial again with
`node eval/compare.mjs eval/integration.test.mjs --out <file>` (about 12 minutes).
