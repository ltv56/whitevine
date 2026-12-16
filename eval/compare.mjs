// Scores the rule checker against ordinary integration tests on the same apps:
// ten broken ones, the correct one many times over, and five broken setups.
//
//   node eval/compare.mjs <integration test file> --out <result.json> [--repeat 20]
//
// A broken app counts as missed only when the run came back green.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { startTestApp } from "../test/helpers.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";
import { exitCodes, overall } from "../src/report.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, repeat: { type: "string", default: "20" } },
});
const repeat = Number(values.repeat);
if (positionals.length !== 1 || !values.out || !Number.isInteger(repeat) || repeat < 1) {
  throw new Error("usage: node eval/compare.mjs <integration test file> --out <result.json> [--repeat 20]");
}
const testFile = positionals[0];

// The app has to stay responsive while a child runs, so this can't be spawnSync.
function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: "ignore" });
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on("close", (code) => { clearTimeout(timer); resolve(code ?? "killed"); });
  });
}

const tools = {
  whitevine: (base) => run(["src/cli.mjs", "examples/refund/rules.mjs", "--base", base]),
  integrationTest: (base) => run(["--test", testFile], { BASE: base }),
};

async function runOn(tool, refund) {
  const app = await startTestApp({ refund });
  const started = performance.now();
  try {
    return { code: await tools[tool](app.base), seconds: (performance.now() - started) / 1000 };
  } finally {
    await app.close();
  }
}

const result = { schema: 1, date: new Date().toISOString().slice(0, 10), node: process.version, repeat, tools: {} };
for (const tool of Object.keys(tools)) {
  const missed = [];
  const codes = {};
  for (const [fault, refund] of Object.entries(faults)) {
    codes[fault] = (await runOn(tool, refund)).code;
    if (codes[fault] === 0) missed.push(fault);
  }
  let falseAlarms = 0;
  let seconds = 0;
  for (let i = 0; i < repeat; i++) {
    const correct = await runOn(tool);
    if (correct.code !== 0) falseAlarms++;
    seconds += correct.seconds / repeat;
  }
  result.tools[tool] = { faults: Object.keys(faults).length, missed, codes, falseAlarms, secondsPerRun: Number(seconds.toFixed(1)) };
  console.log(tool, JSON.stringify(result.tools[tool]));
}

// Broken setups: the checker must say INCONCLUSIVE, whatever the app is like.
async function setupExit(spec, { refund, down } = {}) {
  const app = await startTestApp({ refund });
  if (down) await app.close();
  try {
    return exitCodes[overall((await check({ ...shop, ...spec }, { base: app.base })).rules)];
  } finally {
    if (!down) await app.close();
  }
}
let last = Promise.resolve();
const oneAtATime = shop.rules.filter((rule) => rule.concurrent)
  .map((rule) => ({ ...rule, action: (...args) => (last = last.then(() => rule.action(...args))) }));
result.brokenSetups = {
  loginFails: await setupExit({ users: { ...shop.users, owner: { user: "alice", password: "wrong" } } }),
  appDown: await setupExit({}, { down: true }),
  orderNotCreated: await setupExit({ setup: (owner) => owner.expect(201, "POST", "/orders", { paid: 0 }) }),
  everythingRefused: await setupExit({}, { refund: async () => [409, {}] }),
  noOverlap: await setupExit({ rules: oneAtATime }),
};
console.log("broken setups (2 = inconclusive)", JSON.stringify(result.brokenSetups));

const lines = (file) => readFileSync(file, "utf8").trimEnd().split("\n").length;
result.linesToWrite = { whitevine: lines("examples/refund/rules.mjs"), integrationTest: lines(testFile) };
mkdirSync(path.dirname(values.out), { recursive: true });
writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n");
