// Runs Schemathesis (pinned Docker image) against one bench case and checks the
// same SQL invariant as the main runner. Schemathesis chooses its own requests, so
// there is no attack to fire: each round seeds fresh rows, gives the tool the case's
// OpenAPI description (schemathesis.mjs next to case.json) and a fixed budget, then
// reads what the tool reported and what the database says.
//
//   node bench/baselines/schemathesis/run.mjs <case dir> [--rounds 20] [--out result.json]
//
// Two configurations, both on the same description:
//   stateful  --phases stateful: the call sequences the tool builds from links.
//             Documented as not parallel, but its probes (a request without
//             credentials, say) can overlap the request before them.
//   parallel  every phase, with --workers N: the only way the tool sends requests
//             at the same time.
//
// The invariant is the ground truth ("did the race happen at all"). "Flagged" is
// the tool reporting at least one failure in the round, whatever it is about.
// Exit 0 when the run completed, 2 when the harness itself failed.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { environment } from "../../runner/lib/environment.mjs";
import { lock, stackLock } from "../../runner/lib/lock.mjs";
import { bind } from "../../runner/lib/sql.mjs";
import { stack } from "../../runner/lib/stack.mjs";
import { percent, wilson } from "../../runner/lib/stats.mjs";
import { warmUp } from "../../runner/lib/warmup.mjs";
import { ensureInstalled } from "./install.mjs";

process.on("uncaughtException", (err) => {
  console.error(err);
  process.exit(2);
});

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: "string", default: "20" },
    configs: { type: "string", default: "stateful,parallel" },
    workers: { type: "string", default: "5" },
    "max-examples": { type: "string", default: "30" },
    width: { type: "string", default: "5" },
    "warmup-seconds": { type: "string", default: "6" },
    versions: { type: "string", default: "vulnerable,patched" },
    out: { type: "string" },
    quiet: { type: "boolean", default: false },
  },
});
if (positionals.length !== 1) throw new Error("usage: node run.mjs <case dir> [options]");

const rounds = Number(opt.rounds);
const workers = Number(opt.workers);
const maxExamples = Number(opt["max-examples"]);
const width = Number(opt.width);
const warmupSeconds = Number(opt["warmup-seconds"]);
if (![rounds, workers, maxExamples, width].every((n) => Number.isInteger(n) && n >= 1)) {
  throw new Error("rounds, workers, max-examples and width must be positive integers");
}
if (!Number.isFinite(warmupSeconds) || warmupSeconds < 0) throw new Error("warmup-seconds must be a number, 0 or more");

const CONFIGS = {
  stateful: ["--phases", "stateful"],
  parallel: ["--workers", String(workers)],
};
const configs = opt.configs.split(",");
for (const c of configs) if (!CONFIGS[c]) throw new Error(`unknown configuration "${c}"`);

const caseDir = path.resolve(positionals[0]);
const spec = JSON.parse(readFileSync(path.join(caseDir, "case.json"), "utf8"));
const attack = await import(pathToFileURL(path.join(caseDir, "attack.mjs")).href);
const described = await import(pathToFileURL(path.join(caseDir, "schemathesis.mjs")).href);

const labels = opt.versions.split(",");
for (const label of labels) if (!spec.versions[label]) throw new Error(`case has no "${label}" version`);

const env = stack({
  dir: path.resolve(caseDir, spec.stack.dir),
  versionEnv: spec.stack.versionEnv,
  portEnv: spec.stack.portEnv,
  port: Number(process.env[spec.stack.portEnv] ?? spec.stack.port),
});
const unlockStack = await lock(stackLock(path.resolve(caseDir, spec.stack.dir)));
// A failed run must not leave an older file at --out that reads as its result.
if (opt.out) rmSync(opt.out, { force: true });
const image = ensureInstalled();
const toolUrl = env.base.replace("127.0.0.1", "host.docker.internal");
// one folder per run, so two runs at once don't overwrite each other's description
const workRoot = path.resolve(import.meta.dirname, "../../tools/schemathesis");
mkdirSync(workRoot, { recursive: true });
const work = mkdtempSync(path.join(workRoot, "run-"));

const query = (sql, seed) => env.exec(spec.sql.service, [...spec.sql.command, bind(sql, seed)]).trim();
const lastLine = (text) => text.trim().split("\n").at(-1);

// A round's login runs right after a long tool run, and the web server may have closed
// the idle keep-alive socket fetch picks up (Apache does, AVideo's case); fetch can't
// replay a POST on a socket closed under it. Only that transport error is retried, on a
// fresh connection, and any other error (or a third failure) still stops the run.
async function prepareRound(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await attack.prepare(args);
    } catch (err) {
      if (attempt >= 3 || !String(err?.message).includes("fetch failed")) throw err;
      console.log(`  prepare: ${err.cause?.code ?? "fetch failed"}, retrying (${attempt}/2)`);
    }
  }
}

// The most requests of a list that were in flight at the same time (HAR start + time).
function maxInFlight(entries) {
  const edges = entries.flatMap((e) => {
    const start = Date.parse(e.startedDateTime);
    return [[start, 1], [start + e.time, -1]];
  });
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // an end before a start at the same instant
  let open = 0;
  let most = 0;
  for (const [, delta] of edges) most = Math.max(most, (open += delta));
  return most;
}

// What the tool sent to `target`. A race needs two requests that both pass the check,
// so the overlap that matters is the one between successful requests.
function inspectHar(file, target) {
  const entries = JSON.parse(readFileSync(file, "utf8")).log.entries;
  const hits = entries.filter(
    (e) => e.request.method === target.method && new URL(e.request.url).pathname === target.path,
  );
  const ok = hits.filter((e) => e.response.status >= 200 && e.response.status < 300);
  const byStatus = {};
  for (const e of hits) byStatus[e.response.status] = (byStatus[e.response.status] ?? 0) + 1;
  return {
    requests: entries.length,
    targetRequests: hits.length,
    targetSuccesses: ok.length,
    targetByStatus: byStatus,
    maxOverlap: maxInFlight(hits),
    maxOverlapOk: maxInFlight(ok),
  };
}

async function runConfig(config) {
  const started = Date.now();
  const perRound = [];
  const failureRounds = {};
  const failureTitles = {};
  let broken = 0;
  let effectRounds = 0;
  let flaggedRounds = 0;
  let brokenAndFlagged = 0;
  let toolErrorRounds = 0;

  for (let round = 1; round <= rounds; round++) {
    const seedCommand = spec.seed.command.map((arg) => arg.replaceAll("{concurrency}", String(width)));
    const seed = JSON.parse(lastLine(env.exec(spec.seed.service, seedCommand, spec.seed.user)));
    const { requests } = await prepareRound({ base: env.base, seed, concurrency: width });
    const { openapi, headers, target } = described.build({ seed, requests });
    writeFileSync(path.join(work, "openapi.json"), JSON.stringify(openapi, null, 2));
    // The round's credentials go in a config file in the work folder rather than on the
    // docker command line, where any local process can read them. Schemathesis expands
    // ${NAME} in config values, so a literal "${" is written as "$${".
    const toml = Object.entries(headers)
      .map(([name, value]) => `${JSON.stringify(name)} = ${JSON.stringify(value.replaceAll("${", "$${"))}`)
      .join("\n");
    writeFileSync(path.join(work, "schemathesis.toml"), `[headers]\n${toml}\n`);

    const args = [
      "run", "--rm", "-v", `${work}:/work`, image,
      "--config-file", "/work/schemathesis.toml",
      "run", "/work/openapi.json", "--url", toolUrl,
      ...CONFIGS[config],
      "--max-examples", String(maxExamples), "--seed", String(round),
      "--request-timeout", "10", "--no-color",
      "--report", "har,json", "--report-har-path", "/work/run.har", "--report-json-path", "/work/run.json",
    ];
    const t = Date.now();
    const run = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 900_000 });
    const seconds = (Date.now() - t) / 1000;
    // 1 means the tool reported failures; anything else is the tool or Docker breaking
    if (run.status !== 0 && run.status !== 1) {
      throw new Error(`round ${round}: schemathesis exited ${run.status}\n${run.stdout.slice(-1500)}\n${run.stderr.slice(-800)}`);
    }
    const report = JSON.parse(readFileSync(path.join(work, "run.json"), "utf8"));
    const traffic = inspectHar(path.join(work, "run.har"), target);
    rmSync(path.join(work, "run.json"));
    rmSync(path.join(work, "run.har"));

    const failures = {};
    for (const f of report.failures) {
      failures[f.code] = (failures[f.code] ?? 0) + f.count;
      failureTitles[f.code] = f.title;
    }
    const flagged = report.failures.length > 0;
    const toolErrors = report.errors.length;

    const effect = Number(query(spec.guard, seed)) !== 0;
    const rows = query(spec.invariant, seed);
    const violated = rows !== "";

    if (violated) broken++;
    if (effect) effectRounds++;
    if (flagged) flaggedRounds++;
    if (flagged && violated) brokenAndFlagged++;
    if (toolErrors > 0) toolErrorRounds++;
    for (const code of Object.keys(failures)) failureRounds[code] = (failureRounds[code] ?? 0) + 1;

    perRound.push({
      round,
      violated,
      effect,
      flagged,
      failures,
      toolErrors,
      testCases: report.test_cases.generated,
      ...traffic,
      rows: rows.replace(/\s+/g, " ").slice(0, 200),
      seconds,
    });
    if (!opt.quiet) {
      const codes = Object.keys(failures).join(",") || "-";
      console.log(
        `  round ${round}/${rounds} [${config}] ${traffic.targetRequests} target requests (${traffic.targetSuccesses} ok, overlap ${traffic.maxOverlap}, of the ok ones ${traffic.maxOverlapOk})` +
          ` effect ${effect ? "yes" : "no"} ${violated ? `VIOLATED ${perRound.at(-1).rows}` : "held"} flagged: ${codes} ${seconds.toFixed(0)}s`,
      );
    }
  }

  return {
    config,
    rounds,
    broken,
    rate: broken / rounds,
    ci95: wilson(broken, rounds),
    effectRounds,
    flaggedRounds,
    brokenAndFlagged,
    toolErrorRounds,
    failureRounds,
    failureTitles,
    targetRequests: perRound.reduce((n, r) => n + r.targetRequests, 0),
    targetSuccesses: perRound.reduce((n, r) => n + r.targetSuccesses, 0),
    maxOverlap: Math.max(...perRound.map((r) => r.maxOverlap)),
    maxOverlapOk: Math.max(...perRound.map((r) => r.maxOverlapOk)),
    seconds: (Date.now() - started) / 1000,
    perRound,
  };
}

const result = {
  schema: 3,
  kind: "tool-run",
  tool: JSON.parse(readFileSync(path.join(import.meta.dirname, "tool.json"), "utf8")),
  case: { id: spec.id, title: spec.title, app: spec.app, advisory: spec.advisory },
  protocol: { rounds, configs, workers, maxExamples, width, warmupSeconds },
  env: environment(),
  complete: false,
  versions: [],
};

// The file is rewritten after every finished configuration, so a failure late in a
// long run doesn't lose what was already measured. "complete" is false until the end.
const save = () => {
  if (!opt.out) return;
  mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
  writeFileSync(opt.out, JSON.stringify(result, null, 2) + "\n");
};

// down -v only a stack this run brought up
let started = false;
const cleanUp = () => {
  if (started) env.down();
  started = false;
  rmSync(work, { recursive: true, force: true });
};
// Ctrl+C and a crash skip "finally"; the work folder holds test credentials
process.on("exit", cleanUp);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
try {
  for (const label of labels) {
    const version = spec.versions[label];
    console.log(`\n=== ${spec.id} ${label} ${version} (schemathesis ${result.tool.version})`);
    started = true;
    await env.up(version, spec.stack.healthPath);
    const entry = { label, version, configs: [] };
    result.versions.push(entry);
    for (const config of configs) {
      console.log(` ${config}, ${rounds} rounds (warm-up ${warmupSeconds}s)`);
      await warmUp({ base: env.base, healthPath: spec.stack.healthPath, concurrency: width, seconds: warmupSeconds });
      entry.configs.push(await runConfig(config));
      save();
    }
  }
  result.complete = true;
  save();
} finally {
  cleanUp();
  await unlockStack();
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${spec.id}: ${spec.title} (schemathesis ${result.tool.version})`);
console.log(`${pad("version", 22)}${pad("config", 10)}${pad("broken", 9)}${pad("rate", 7)}${pad("95% CI", 10)}${pad("effect", 8)}${pad("flagged", 9)}flagged+broken`);
for (const v of result.versions) {
  for (const c of v.configs) {
    const ci = `${percent(c.ci95[0])}-${percent(c.ci95[1])}`;
    console.log(`${pad(`${v.version} (${v.label})`, 22)}${pad(c.config, 10)}${pad(`${c.broken}/${c.rounds}`, 9)}${pad(percent(c.rate), 7)}${pad(ci, 10)}${pad(`${c.effectRounds}/${c.rounds}`, 8)}${pad(`${c.flaggedRounds}/${c.rounds}`, 9)}${c.brokenAndFlagged}/${c.broken}`);
  }
}

if (opt.out) console.log(`\nwrote ${opt.out}`);
