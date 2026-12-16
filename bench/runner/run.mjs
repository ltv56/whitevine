// Runs one bench case against its vulnerable and patched versions with a fixed
// protocol: a sequential control, then concurrent rounds at each concurrency.
// Each round seeds fresh rows, sends the attack, checks a SQL invariant.
//
//   node bench/runner/run.mjs <case dir> [--sender node|race-the-web] [--rounds 50] [--out result.json]
//
// The SQL invariant is the ground truth for every round. The sender only decides
// how the requests go out. Two response-only detectors are recorded next to it, so
// a tool that never sees the database can be scored against the same rounds:
//   diff    the sender saw more than one distinct response
//   excess  more responses looked successful than the case allows
//
// Exit 0 when the run completed (read the table for what it found), 2 when the
// harness itself failed. A round where the attack had no effect is a harness
// failure, never a pass.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { environment } from "./lib/environment.mjs";
import { lock, stackLock } from "./lib/lock.mjs";
import { nodeSender } from "./lib/node-sender.mjs";
import { bind } from "./lib/sql.mjs";
import { stack } from "./lib/stack.mjs";
import { percent, wilson } from "./lib/stats.mjs";
import { warmUp as warmUpApp } from "./lib/warmup.mjs";

process.on("uncaughtException", (err) => {
  console.error(err);
  process.exit(2);
});

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    sender: { type: "string", default: "node" },
    rounds: { type: "string", default: "50" },
    "sequential-rounds": { type: "string", default: "5" },
    "warmup-seconds": { type: "string", default: "6" },
    concurrency: { type: "string", default: "2,5" },
    versions: { type: "string", default: "vulnerable,patched" },
    out: { type: "string" },
    quiet: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
  },
});
if (positionals.length !== 1) throw new Error("usage: node run.mjs <case dir> [options]");

const rounds = Number(opt.rounds);
const sequentialRounds = Number(opt["sequential-rounds"]);
const concurrencies = opt.concurrency.split(",").map(Number);
const warmupSeconds = Number(opt["warmup-seconds"]);
if (!Number.isFinite(warmupSeconds) || warmupSeconds < 0) throw new Error("warmup-seconds must be a number, 0 or more");
if (![rounds, sequentialRounds, ...concurrencies].every((n) => Number.isInteger(n) && n >= 1)) {
  throw new Error("rounds, sequential-rounds and concurrency must be positive integers");
}
if (concurrencies.some((n) => n < 2)) throw new Error("concurrency must be at least 2");
if (!["node", "race-the-web"].includes(opt.sender)) throw new Error(`unknown sender "${opt.sender}"`);

const caseDir = path.resolve(positionals[0]);
const spec = JSON.parse(readFileSync(path.join(caseDir, "case.json"), "utf8"));
const attack = await import(pathToFileURL(path.join(caseDir, "attack.mjs")).href);
if (!Array.isArray(attack.expectedStatuses) || typeof attack.succeeded !== "function") {
  throw new Error("attack.mjs must export expectedStatuses and succeeded");
}
if (!Number.isInteger(spec.allowedSuccesses)) throw new Error("case.json needs allowedSuccesses");

const labels = opt.versions.split(",");
for (const label of labels) {
  if (!spec.versions[label]) throw new Error(`case has no "${label}" version`);
}

const env = stack({
  dir: path.resolve(caseDir, spec.stack.dir),
  versionEnv: spec.stack.versionEnv,
  portEnv: spec.stack.portEnv,
  port: Number(process.env[spec.stack.portEnv] ?? spec.stack.port),
});
const unlockStack = await lock(stackLock(path.resolve(caseDir, spec.stack.dir)));
// A failed run must not leave an older file at --out that reads as its result.
if (opt.out) rmSync(opt.out, { force: true });

const query = (sql, seed) => env.exec(spec.sql.service, [...spec.sql.command, bind(sql, seed)]).trim();
const lastLine = (text) => text.trim().split("\n").at(-1);
const tally = (counts) =>
  Object.entries(counts)
    .sort()
    .map(([label, n]) => `${label}x${n}`)
    .join(" ");

const warmUp = (concurrency) =>
  warmUpApp({ base: env.base, healthPath: spec.stack.healthPath, concurrency, seconds: warmupSeconds });

async function runMode(sender, { sequential, concurrency, rounds }) {
  const started = Date.now();
  const perRound = [];
  let broken = 0;
  let failedRequests = 0;
  let firstViolationSeconds = null;

  for (let round = 1; round <= rounds; round++) {
    const seedCommand = spec.seed.command.map((arg) => arg.replaceAll("{concurrency}", String(concurrency)));
    const seed = JSON.parse(lastLine(env.exec(spec.seed.service, seedCommand, spec.seed.user)));
    const { requests } = await attack.prepare({ base: env.base, seed, concurrency });
    if (requests.length !== concurrency) {
      throw new Error(`attack.prepare returned ${requests.length} requests for concurrency ${concurrency}`);
    }

    const sent = await sender.send(requests, { sequential });

    const outcomes = {};
    const errors = [];
    let successes = 0;
    for (const response of sent.responses) {
      const label = response.error ? "error" : String(response.status);
      outcomes[label] = (outcomes[label] ?? 0) + 1;
      if (response.error) {
        failedRequests++;
        errors.push(response.error);
      } else if (!attack.expectedStatuses.includes(response.status)) {
        failedRequests++;
        errors.push(`HTTP ${response.status}`);
      } else if (attack.succeeded(response)) {
        successes++;
      }
    }
    if (sent.missing > 0) {
      failedRequests += sent.missing;
      errors.push(`${sent.missing} response(s) never arrived`);
    }

    // an attack with no effect means the harness is broken, not that the app is safe
    const effect = query(spec.guard, seed);
    if (Number(effect) === 0) {
      throw new Error(`round ${round}: the attack had no effect (guard returned "${effect}"); outcomes ${tally(outcomes)} ${errors.join("; ")}`);
    }

    const rows = query(spec.invariant, seed);
    const violated = rows !== "";
    if (violated) {
      broken++;
      firstViolationSeconds ??= (Date.now() - started) / 1000;
    }
    const detectors = { diff: sent.unique > 1, excess: successes > spec.allowedSuccesses };
    perRound.push({
      round,
      outcomes,
      violated,
      uniqueResponses: sent.unique,
      successes,
      detectors,
      rows: rows.replace(/\s+/g, " ").slice(0, 200),
      errors,
    });
    if (!opt.quiet) {
      const flags = Object.entries(detectors).filter(([, on]) => on).map(([name]) => name).join(",") || "-";
      console.log(`  round ${round}/${rounds} [${tally(outcomes)}] ${violated ? `VIOLATED ${perRound.at(-1).rows}` : "ok"} detectors: ${flags}${errors.length ? ` errors: ${errors.join("; ")}` : ""}`);
    }
  }

  return {
    mode: sequential ? "sequential" : "concurrent",
    concurrency,
    rounds,
    broken,
    failedRequests,
    rate: broken / rounds,
    ci95: wilson(broken, rounds),
    firstViolationSeconds,
    seconds: (Date.now() - started) / 1000,
    perRound,
  };
}

const result = {
  schema: 2,
  case: { id: spec.id, title: spec.title, app: spec.app, advisory: spec.advisory },
  protocol: { sequentialRounds, concurrency: concurrencies, rounds, warmupSeconds, allowedSuccesses: spec.allowedSuccesses },
  env: environment(),
  versions: [],
};

let sender;
// down -v only a stack this run brought up: if the sender failed to start, the stack
// may belong to another run
let started = false;
const cleanUp = () => {
  if (started && !opt.keep) env.down();
  started = false;
};
// Ctrl+C and a crash skip "finally", so the stack also goes down on exit
process.on("exit", cleanUp);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
try {
  sender =
    opt.sender === "race-the-web"
      ? await (await import("../baselines/race-the-web/sender.mjs")).raceTheWebSender()
      : nodeSender();
  result.protocol.sender = sender.name;

  for (const label of labels) {
    const version = spec.versions[label];
    console.log(`\n=== ${spec.id} ${label} ${version} (sender: ${sender.name})`);
    started = true;
    await env.up(version, spec.stack.healthPath);
    const modes = [];
    console.log(` sequential control, ${sequentialRounds} rounds`);
    modes.push(await runMode(sender, { sequential: true, concurrency: 2, rounds: sequentialRounds }));
    for (const concurrency of concurrencies) {
      console.log(` concurrency ${concurrency}, ${rounds} rounds (warm-up ${warmupSeconds}s)`);
      await warmUp(concurrency);
      modes.push(await runMode(sender, { sequential: false, concurrency, rounds }));
    }
    result.versions.push({ label, version, modes });
  }
  if (opt.out) {
    mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
    writeFileSync(opt.out, JSON.stringify(result, null, 2) + "\n");
  }
} finally {
  await sender?.close();
  cleanUp();
  await unlockStack();
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${spec.id}: ${spec.title} (sender: ${sender.name})`);
console.log(`${pad("version", 22)}${pad("mode", 16)}${pad("broken", 9)}${pad("rate", 7)}${pad("95% CI", 10)}${pad("failed", 8)}first violation`);
for (const v of result.versions) {
  for (const m of v.modes) {
    const mode = m.mode === "sequential" ? "sequential" : `concurrency ${m.concurrency}`;
    const ci = `${percent(m.ci95[0])}-${percent(m.ci95[1])}`;
    const first = m.firstViolationSeconds === null ? "-" : `${m.firstViolationSeconds.toFixed(1)}s`;
    console.log(`${pad(`${v.version} (${v.label})`, 22)}${pad(mode, 16)}${pad(`${m.broken}/${m.rounds}`, 9)}${pad(percent(m.rate), 7)}${pad(ci, 10)}${pad(m.failedRequests, 8)}${first}`);
  }
}
const patched = result.versions.find((v) => v.label === "patched");
if (patched?.modes.some((m) => m.broken > 0)) console.log("\nWARNING: the patched version broke the invariant (false positive or incomplete fix)");

if (opt.out) console.log(`\nwrote ${opt.out}`);
