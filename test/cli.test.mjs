import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import http from "node:http";
import { faults } from "../examples/refund/faults.mjs";
import { onUsablePort, startTestApp } from "./helpers.mjs";

const run = (...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, ["src/cli.mjs", ...args], { timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }));
  });

async function runOn(refund, ...args) {
  const app = await startTestApp({ refund });
  try {
    return await run("examples/refund/rules.mjs", "--base", app.base, ...args);
  } finally {
    await app.close();
  }
}

test("exit 0 when every rule passes", async () => {
  const { code, stdout } = await runOn();
  assert.equal(code, 0, stdout);
  assert.equal(stdout.match(/^PASS /gm).length, 3);
});

test("exit 1 on a violation, and the JSON says the same as the text", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "whitevine-"));
  try {
    const out = path.join(dir, "report.json");
    const { code, stdout } = await runOn(faults.F8, "--json", out);
    assert.equal(code, 1, stdout);
    const text = await readFile(out, "utf8");
    const report = JSON.parse(text);
    assert.equal(report.status, "FAIL");
    assert.deepEqual(report.rules.map((rule) => rule.status), ["PASS", "PASS", "FAIL"]);
    const lines = stdout.split(/\r?\n/);
    for (const rule of report.rules) {
      const i = lines.findIndex((line) => line.endsWith(`(${rule.id})`));
      assert.ok(lines[i].startsWith(`${rule.status} `), lines[i]);
      assert.equal(lines[i + 1].trim(), rule.reason);
    }
    assert.doesNotMatch(text + stdout, /Bearer|alice-demo/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("exit 2 when nothing could be checked", async () => {
  const { code, stdout } = await runOn(async () => [409, {}]);
  assert.equal(code, 2);
  assert.equal(stdout.match(/^INCONCLUSIVE /gm).length, 3);
});

test("a failure outranks an inconclusive rule", async () => {
  const refund = async ({ order, body }) => {
    order.refunds.push({ id: 1, amount: body.amount });
    return [500, {}];
  };
  assert.equal((await runOn(refund)).code, 1);
});

test("refuses to send anything to another machine", async () => {
  const { code, stderr } = await run("examples/refund/rules.mjs", "--base", "http://whitevine.invalid");
  assert.equal(code, 2);
  assert.match(stderr, /only runs against this machine/);
});

test("exit 2 on a missing rules file or a report that can't be written", async () => {
  assert.equal((await run("nope.mjs", "--base", "http://127.0.0.1:1")).code, 2);
  assert.equal((await runOn(undefined, "--json", "no/such/dir/report.json")).code, 2);
});

test("keeps the path of --base", async () => {
  const paths = [];
  const { base, close } = await onUsablePort(async () => {
    const server = http.createServer((req, res) => { paths.push(req.url); res.writeHead(404).end(); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
    };
  });
  paths.length = 0;
  await run("examples/refund/rules.mjs", "--base", `${base}/api/`);
  await close();
  assert.equal(paths[0], "/api/login");
});
