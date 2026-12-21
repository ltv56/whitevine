// Prints markdown tables for each result file written by run.mjs --out.
//
//   node bench/runner/report.mjs bench/results/2026-12-04/*.json
import { readFileSync } from "node:fs";
import { percent, wilson } from "./lib/stats.mjs";

const files = process.argv.slice(2);
if (files.length === 0) throw new Error("usage: node report.mjs <result.json>...");

// What each response-only detector means (see run.mjs).
const DETECTORS = {
  diff: "more than one distinct response",
  excess: "more successes than allowed",
};

const ratio = (k, n) => {
  if (n === 0) return "-";
  const [lo, hi] = wilson(k, n);
  return `${k}/${n} (${percent(lo)}-${percent(hi)})`;
};

// A tool that picks its own requests (schema 3, see baselines/schemathesis/run.mjs).
function printToolRun(r) {
  const { protocol: p, env, tool } = r;
  const commit = env.commit ? ` ${env.commit.slice(0, 7)}${env.dirty ? " (uncommitted changes)" : ""}` : "";
  console.log(`### ${r.case.id}: ${r.case.title}\n`);
  console.log(
    `${r.case.app}, ${r.case.advisory}. Tool: ${tool.name} ${tool.version}. ${env.date.slice(0, 10)}, commit${commit}. ` +
      `${p.rounds} rounds per configuration, --max-examples ${p.maxExamples}, \`parallel\` is --workers ${p.workers}, ${p.warmupSeconds}s warm-up. ` +
      `${env.platform}, ${env.cpus} CPUs, ${env.memoryGB} GB, Docker ${env.docker}.\n`,
  );
  if (r.complete === false) console.log("**Incomplete run: configurations after the last one listed are missing.**\n");
  console.log(
    "| Version | Configuration | Broken | Rate | 95% CI | Rounds with effect | Target requests per round | Most successes in flight together | Flagged by the tool | Flagged when broken |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const reported = [];
  for (const v of r.versions) {
    for (const c of v.configs) {
      console.log(
        `| ${v.version} (${v.label}) | ${c.config} | ${c.broken}/${c.rounds} | ${percent(c.rate)} | ` +
          `${percent(c.ci95[0])}-${percent(c.ci95[1])} | ${c.effectRounds}/${c.rounds} | ${Math.round(c.targetRequests / c.rounds)} | ` +
          `${c.maxOverlapOk} | ${c.flaggedRounds}/${c.rounds} | ${c.brokenAndFlagged}/${c.broken} |`,
      );
      const codes = Object.entries(c.failureRounds).map(([code, n]) => `${code} ${c.failureTitles[code]} (${n}/${c.rounds})`);
      reported.push(`| ${v.version} (${v.label}) | ${c.config} | ${codes.join("; ") || "nothing"} |`);
    }
  }
  // the tool's own errors (requests it could not complete) are not findings, but a
  // round with them tested less than the others, so they are listed, never dropped
  const errored = r.versions.flatMap((v) =>
    v.configs.filter((c) => c.toolErrorRounds > 0).map((c) => `${v.version} (${v.label}) ${c.config} ${c.toolErrorRounds}/${c.rounds}`),
  );
  if (errored.length) console.log(`\nRounds where the tool reported errors of its own (not findings): ${errored.join("; ")}.`);
  console.log("\nWhat the tool reported, in how many rounds:\n");
  console.log("| Version | Configuration | Failures |");
  console.log("| --- | --- | --- |");
  for (const row of reported) console.log(row);
  console.log();
}

for (const file of files) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  if (r.kind === "tool-run") {
    printToolRun(r);
    continue;
  }
  const { protocol: p, env } = r;
  const commit = env.commit ? ` ${env.commit.slice(0, 7)}${env.dirty ? " (uncommitted changes)" : ""}` : "";

  console.log(`### ${r.case.id}: ${r.case.title}\n`);
  console.log(
    `${r.case.app}, ${r.case.advisory}. Sender: ${p.sender ?? "node fetch"}. ${env.date.slice(0, 10)}, commit${commit}. ` +
      `${p.sequentialRounds} sequential rounds, ${p.rounds} rounds per concurrency, ${p.warmupSeconds}s warm-up. ` +
      `${env.platform}, ${env.cpus} CPUs, ${env.memoryGB} GB, Docker ${env.docker}.\n`,
  );
  console.log("| Version | Mode | Broken | Rate | 95% CI | Failed requests | First violation |");
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const v of r.versions) {
    for (const m of v.modes) {
      const mode = m.mode === "sequential" ? "sequential" : `concurrency ${m.concurrency}`;
      const first = m.firstViolationSeconds === null ? "-" : `${m.firstViolationSeconds.toFixed(1)} s`;
      console.log(
        `| ${v.version} (${v.label}) | ${mode} | ${m.broken}/${m.rounds} | ${percent(m.rate)} | ` +
          `${percent(m.ci95[0])}-${percent(m.ci95[1])} | ${m.failedRequests} | ${first} |`,
      );
    }
  }
  console.log();

  // Response-only detectors, scored against the SQL invariant as ground truth.
  // Caught: of the rounds where the invariant broke, how many the detector flagged.
  // False alarms: of the rounds where it held, how many the detector flagged.
  // The sequential control counts too: its rounds are the cleanest held rounds, and
  // a version whose concurrent rounds all break has no other held rounds to score.
  const rows = [];
  for (const v of r.versions) {
    for (const m of v.modes.filter((m) => m.perRound[0]?.detectors)) {
      const violated = m.perRound.filter((x) => x.violated);
      const clean = m.perRound.filter((x) => !x.violated);
      const mode = m.mode === "sequential" ? "sequential" : `concurrency ${m.concurrency}`;
      for (const [key, label] of Object.entries(DETECTORS)) {
        rows.push(
          `| ${v.version} (${v.label}) | ${mode} | ${label} | ` +
            `${ratio(violated.filter((x) => x.detectors[key]).length, violated.length)} | ` +
            `${ratio(clean.filter((x) => x.detectors[key]).length, clean.length)} |`,
        );
      }
    }
  }
  if (rows.length > 0) {
    console.log("Response-only detectors, scored against the invariant:\n");
    console.log("| Version | Mode | Detector flags a round when | Caught (broken rounds flagged) | False alarms (held rounds flagged) |");
    console.log("| --- | --- | --- | --- | --- |");
    for (const row of rows) console.log(row);
    console.log();
  }
}
