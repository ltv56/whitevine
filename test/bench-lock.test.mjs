import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lock } from "../bench/runner/lib/lock.mjs";

// Another process that takes the lock and holds it until it is killed.
async function holder(name) {
  const code = `import { lock } from "./bench/runner/lib/lock.mjs";
    try { await lock(${JSON.stringify(name)}); console.log("got it"); setInterval(() => {}, 1000); }
    catch { console.log("refused"); process.exit(); }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
  const [out] = await once(child.stdout, "data");
  return { child, answer: String(out).trim() };
}

test("a second run is refused until the first lets go", async () => {
  const unlock = await lock("test-a");
  assert.equal((await holder("test-a")).answer, "refused");
  await unlock();
  const again = await lock("test-a");
  await again();
});

test("two names don't block each other", async () => {
  const a = await lock("test-a");
  const b = await lock("test-b");
  await a();
  await b();
});

test("the lock of a killed run is free again", async () => {
  const { child, answer } = await holder("test-c");
  assert.equal(answer, "got it");
  child.kill("SIGKILL");
  await once(child, "exit");
  const unlock = await lock("test-c");
  await unlock();
});

test("an empty lock file from an older version blocks nobody", async () => {
  const file = path.join(os.tmpdir(), "whitevine-test-d.lock");
  writeFileSync(file, "");
  try {
    const unlock = await lock("test-d");
    await unlock();
  } finally {
    rmSync(file, { force: true });
  }
});

test("only one of several runs that start together gets in", async () => {
  const runs = await Promise.all(Array.from({ length: 6 }, () => holder("test-e")));
  runs.forEach(({ child }) => child.kill("SIGKILL"));
  assert.equal(runs.filter(({ answer }) => answer === "got it").length, 1);
});
