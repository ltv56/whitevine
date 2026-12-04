// Prints a markdown table for each result file written by run.mjs --out.
//
//   node bench/runner/report.mjs bench/results/2026-12-04/*.json
import { readFileSync } from "node:fs";
import { percent } from "./lib/stats.mjs";

const files = process.argv.slice(2);
if (files.length === 0) throw new Error("usage: node report.mjs <result.json>...");

for (const file of files) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const { protocol: p, env } = r;
  const commit = env.commit ? ` ${env.commit.slice(0, 7)}${env.dirty ? " (uncommitted changes)" : ""}` : "";

  console.log(`### ${r.case.id}: ${r.case.title}\n`);
  console.log(
    `${r.case.app}, ${r.case.advisory}. ${env.date.slice(0, 10)}, commit${commit}. ` +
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
}
