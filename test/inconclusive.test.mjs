import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "../examples/refund/app.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";
import { checkApp } from "./helpers.mjs";

// Every rule has to come back INCONCLUSIVE, with a reason that names the problem.
function allInconclusive(report, reason) {
  for (const rule of report.rules) {
    assert.equal(rule.status, "INCONCLUSIVE", `${rule.id}: ${rule.reason}`);
    assert.match(rule.reason, reason);
  }
  assert.equal(report.rules.length, shop.rules.length);
}

test("login does not work", async () => {
  const users = { ...shop.users, owner: { user: "alice", password: "wrong" } };
  allInconclusive(await checkApp({ spec: { users } }), /\/login gave HTTP 401/);
});

test("the app is not running", async () => {
  const app = await startApp();
  await app.close();
  allInconclusive(await check(shop, { base: app.base }), /ECONNREFUSED/);
});

test("the order can't be created", async () => {
  const setup = (owner) => owner.expect(201, "POST", "/orders", { paid: 0 });
  allInconclusive(await checkApp({ spec: { setup } }), /\/orders gave HTTP 400/);
});

test("the app refuses every refund", async () => {
  const refund = async () => [409, { error: "closed" }];
  allInconclusive(await checkApp({ refund }), /saved nothing/);
});

test("requests meant to go together went one by one", async () => {
  let last = Promise.resolve();
  const rules = shop.rules.map((rule) => ({
    ...rule,
    action: (...args) => (last = last.then(() => rule.action(...args))),
  }));
  const report = await checkApp({ spec: { rules }, only: ["refund-limit-concurrent"] });
  assert.equal(report.rules[0].status, "INCONCLUSIVE");
  assert.match(report.rules[0].reason, /did not overlap/);
});

test("a request the app crashed on is not taken as a refusal", async () => {
  let calls = 0;
  const refund = async ({ order, body }) => {
    if (++calls > 1) return [500, { error: "boom" }];
    order.refunds.push({ id: 1, amount: body.amount });
    return [201, {}];
  };
  const report = await checkApp({ refund, only: ["refund-limit"] });
  assert.equal(report.rules[0].status, "INCONCLUSIVE");
  assert.match(report.rules[0].reason, /HTTP 500/);
});

test("the app told a stranger yes but nothing changed", async () => {
  const refund = async ({ order, userId, body }) => {
    if (order.owner === userId) order.refunds.push({ id: 1, amount: body.amount });
    return [201, {}];
  };
  const report = await checkApp({ refund, only: ["refund-owner"] });
  assert.equal(report.rules[0].status, "INCONCLUSIVE");
});

test("an amount is missing from the order", async () => {
  const refund = async ({ order }) => {
    order.refunds.push({ id: 1 });
    return [201, {}];
  };
  allInconclusive(await checkApp({ refund }), /amount is missing/);
});

test("a violation counts even when other requests failed", async () => {
  let calls = 0;
  const refund = async ({ order, body }) => {
    order.refunds.push({ id: ++calls, amount: body.amount });
    return calls % 2 ? [201, {}] : [500, {}];
  };
  const report = await checkApp({ refund, only: ["refund-limit"] });
  assert.equal(report.rules[0].status, "FAIL");
});
