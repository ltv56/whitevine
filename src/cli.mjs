// Checks an app's rules against a copy of it running on this machine.
//
//   node src/cli.mjs <rules file> --base http://127.0.0.1:4100 [--json report.json]
//
// Exit 0 when every rule passed, 1 when one failed, 2 when one could not be
// checked or the command itself went wrong.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { check } from "./check.mjs";
import { asText, exitCodes, overall } from "./report.mjs";

const LOCAL = ["127.0.0.1", "localhost", "[::1]"];

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { base: { type: "string" }, json: { type: "string" } },
  });
  if (positionals.length !== 1 || !values.base) {
    throw new Error("usage: node src/cli.mjs <rules file> --base <url> [--json <file>]");
  }
  const base = new URL(values.base);
  // the checks try to break the app's rules, so never aim them at a live one
  if (!LOCAL.includes(base.hostname)) throw new Error(`whitevine only runs against this machine, not ${base.hostname}`);

  const spec = await import(pathToFileURL(path.resolve(positionals[0])).href);
  const { rules } = await check(spec, { base: base.origin + base.pathname.replace(/\/+$/, "") });
  const report = { schema: 1, status: overall(rules), rules };
  console.log(asText(report));
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2) + "\n");
  return exitCodes[report.status];
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 2;
}
