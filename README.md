# Whitevine

**Declare your app's rules. Whitevine plays several users trying to break them, then shows you the evidence.**

Say a customer paid 100.00. Two refunds of 75.00 each look fine alone, but together they pay out 150.00. Whitevine
sends them one by one and at the same time, tries them as another user too, and reads back what the app saved:

```text
FAIL          The refund limit holds when requests arrive together  (refund-limit-concurrent)
              round 1, 5 times 7500 at once: paid 10000, refunded 37500
```

Every rule gets its own result: `PASS`, `FAIL`, or `INCONCLUSIVE` when there is not enough evidence to call it a pass.

## Try it

Needs Node.js 26. Nothing to install.

```sh
node examples/refund/app.mjs
```

In a second terminal:

```sh
node src/cli.mjs examples/refund/rules.mjs --base http://127.0.0.1:4100
```

The rules are in [examples/refund/rules.mjs](examples/refund/rules.mjs).

## Status

An experiment that has ended. The checker caught all ten broken versions of one small sample app, and so did ordinary
integration tests written by coding agents, even when nobody told them the rules. [The write-up](docs/rule-check.md) has
the numbers and the limits. If an agent writes your tests, ask it for these cases first.

It only runs against an app on your own machine, with test data, and it never needs your database.

[bench/](bench/) holds earlier work: real race condition CVEs reproduced in Docker.

## License

[Apache-2.0](LICENSE)
