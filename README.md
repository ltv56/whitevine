# Whitevine

Open-source tool to catch business-logic race conditions in CI: double charges,
reused vouchers, overselling.

It fires concurrent requests at your backend, widens the race window with a
delay-injecting database proxy, checks invariants written in SQL, and reports
the query interleaving that broke them.

**Status:** early. No usable code yet. The first milestone is a benchmark that
shows existing tools miss real bugs.

Only for systems you own: every run needs direct database access.

## License

[Apache-2.0](LICENSE)
