// Runs one bench case against its vulnerable and patched versions with a fixed
// protocol: a sequential control, then concurrent rounds at each concurrency.
// Each round seeds fresh rows, fires the attack, checks a SQL invariant.
//
//   node bench/runner/run.mjs <case dir> [--rounds 50] [--concurrency 2,5] [--out result.json]
//
// Exit 0 when the run completed (read the table for what it found), 2 when the
// harness itself failed. A round where the attack had no effect is a harness
// failure, never a pass.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { bind } from "./lib/sql.mjs";
import { stack } from "./lib/stack.mjs";
import { percent, wilson } from "./lib/stats.mjs";

process.on("uncaughtException", (err) => {
  console.error(err);
  process.exit(2);
});

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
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
if (!(warmupSeconds >= 0)) throw new Error("warmup-seconds must be 0 or more");
if (![rounds, sequentialRounds, ...concurrencies].every((n) => Number.isInteger(n) && n >= 1)) {
  throw new Error("rounds, sequential-rounds and concurrency must be positive integers");
}
if (concurrencies.some((n) => n < 2)) throw new Error("concurrency must be at least 2");

const caseDir = path.resolve(positionals[0]);
const spec = JSON.parse(readFileSync(path.join(caseDir, "case.json"), "utf8"));
const attack = await import(pathToFileURL(path.join(caseDir, "attack.mjs")).href);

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

const query = (sql, seed) => env.exec(spec.sql.service, [...spec.sql.command, bind(sql, seed)]).trim();
const lastLine = (text) => text.trim().split("\n").at(-1);
const tally = (counts) =>
  Object.entries(counts)
    .sort()
    .map(([label, n]) => `${label}x${n}`)
    .join(" ");

// A cold app serves the first concurrent requests one after another (the worker
// pool has not grown yet), which hides races. Hit a cheap page with parallel
// requests until the pool has grown, before any concurrent round is counted.
async function warmUp(concurrency) {
  const until = Date.now() + warmupSeconds * 1000;
  while (Date.now() < until) {
    await Promise.all(
      Array.from({ length: concurrency * 4 }, () =>
        fetch(env.base + spec.stack.healthPath, { redirect: "manual" }).then((r) => r.arrayBuffer()),
      ),
    );
  }
}

async function runMode({ sequential, concurrency, rounds }) {
  const started = Date.now();
  const perRound = [];
  let broken = 0;
  let failedRequests = 0;
  let firstViolationSeconds = null;

  for (let round = 1; round <= rounds; round++) {
    const seedCommand = spec.seed.command.map((arg) => arg.replaceAll("{concurrency}", String(concurrency)));
    const seed = JSON.parse(lastLine(env.exec(spec.seed.service, seedCommand, spec.seed.user)));
    const fire = await attack.prepare({ base: env.base, seed, concurrency });

    // fire(i) is request number i of this round; most attacks ignore i
    const settled = [];
    if (sequential) {
      for (let i = 0; i < concurrency; i++) settled.push(...(await Promise.allSettled([fire(i)])));
    } else {
      settled.push(...(await Promise.allSettled(Array.from({ length: concurrency }, (_, i) => fire(i)))));
    }

    const outcomes = {};
    const errors = [];
    for (const r of settled) {
      if (r.status === "fulfilled") outcomes[r.value] = (outcomes[r.value] ?? 0) + 1;
      else {
        failedRequests++;
        errors.push(String(r.reason?.message ?? r.reason).split("\n")[0]);
      }
    }

    // an attack with no effect means the harness is broken, not that the app is safe
    const effect = query(spec.guard, seed);
    if (effect === "" || effect === "0") {
      throw new Error(`round ${round}: the attack had no effect (guard returned "${effect}"); outcomes ${tally(outcomes)} ${errors.join("; ")}`);
    }

    const rows = query(spec.invariant, seed);
    const violated = rows !== "";
    if (violated) {
      broken++;
      firstViolationSeconds ??= (Date.now() - started) / 1000;
    }
    perRound.push({ round, outcomes, violated, rows: rows.replace(/\s+/g, " ").slice(0, 200), errors });
    if (!opt.quiet) {
      console.log(`  round ${round}/${rounds} [${tally(outcomes)}] ${violated ? `VIOLATED ${perRound.at(-1).rows}` : "ok"}${errors.length ? ` errors: ${errors.join("; ")}` : ""}`);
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

const sh = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", cwd: import.meta.dirname }).trim();
  } catch {
    return null;
  }
};

const result = {
  schema: 1,
  case: { id: spec.id, title: spec.title, app: spec.app, advisory: spec.advisory },
  protocol: { sequentialRounds, concurrency: concurrencies, rounds, warmupSeconds },
  env: {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 2 ** 30),
    docker: sh("docker", ["version", "--format", "{{.Server.Version}}"]),
    commit: sh("git", ["rev-parse", "HEAD"]),
    // changes to the measured code only; result files written by earlier runs don't count
    dirty: Boolean(sh("git", ["status", "--porcelain", "--", "..", ":(exclude)../results"])),
  },
  versions: [],
};

try {
  for (const label of labels) {
    const version = spec.versions[label];
    console.log(`\n=== ${spec.id} ${label} ${version}`);
    await env.up(version, spec.stack.healthPath);
    const modes = [];
    console.log(` sequential control, ${sequentialRounds} rounds`);
    modes.push(await runMode({ sequential: true, concurrency: 2, rounds: sequentialRounds }));
    for (const concurrency of concurrencies) {
      console.log(` concurrency ${concurrency}, ${rounds} rounds (warm-up ${warmupSeconds}s)`);
      await warmUp(concurrency);
      modes.push(await runMode({ sequential: false, concurrency, rounds }));
    }
    result.versions.push({ label, version, modes });
  }
} finally {
  if (!opt.keep) env.down();
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${spec.id}: ${spec.title}`);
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

if (opt.out) {
  mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
  writeFileSync(opt.out, JSON.stringify(result, null, 2) + "\n");
  console.log(`\nwrote ${opt.out}`);
}
