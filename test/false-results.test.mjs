import assert from "node:assert/strict";
import { test } from "node:test";
import { refund as correctRefund } from "../examples/refund/app.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { checkApp } from "./helpers.mjs";

const byId = (id) => shop.rules.find((rule) => rule.id === id);
const one = async (options) => (await checkApp(options)).rules[0];
const withRule = (id, changes) => ({ spec: { rules: [{ ...byId(id), ...changes }] } });

test("a stranger who was never signed in proves nothing", async () => {
  const login = async (http, account) =>
    account.user === "bob" ? { headers: { authorization: "Bearer undefined" } } : shop.login(http, account);
  const rule = await one({ fault: "F1", only: ["refund-owner"], spec: { login } });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});

for (const [what, id, changes] of [
  ["no rounds", "refund-limit-concurrent", { concurrent: { input: 7_500, times: 5 } }],
  ["one request at a time", "refund-limit-concurrent", { concurrent: { input: 7_500, times: 1, rounds: 5 } }],
  ["no owner-only requests", "refund-owner", { ownerOnly: () => [] }],
  ["no tries", "refund-limit", { tries: [] }],
  ["an empty try", "refund-limit", { tries: [[]] }],
]) {
  test(`a rule with ${what} is not a pass`, async () => {
    const rule = await one(withRule(id, changes));
    assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
  });
}

test("a doubtful first request does not hide a later violation by a stranger", async () => {
  const refund = async (call) => {
    if (call.order.owner !== call.userId && call.body.userId === undefined) return [200, {}];
    return faults.F3(call);
  };
  assert.equal((await one({ refund, only: ["refund-owner"] })).status, "FAIL");
});

test("a crash in the first round does not hide a race in the next", async () => {
  let calls = 0;
  const refund = async (call) => (++calls <= 5 ? [500, {}] : faults.F8(call));
  assert.equal((await one({ refund, only: ["refund-limit-concurrent"] })).status, "FAIL");
});

test("an order that is still being set up is not blamed on the stranger", async () => {
  const setup = async (owner) => {
    const order = await shop.setup(owner);
    order.readyAt = performance.now() + 150;
    return order;
  };
  const read = async (owner, order) => ({
    ...(await shop.read(owner, order)),
    state: performance.now() < order.readyAt ? "pending" : "paid",
  });
  const rule = await one({ only: ["refund-owner"], spec: { setup, read } });
  assert.equal(rule.status, "PASS", rule.reason);
});

test("every try has to save something, unless it should be refused", async () => {
  // refuses everything on the second order, the one that gets the one-cent try
  const seen = [];
  const refund = async (call) => {
    if (!seen.includes(call.order)) seen.push(call.order);
    return call.order === seen[1] ? [403, {}] : correctRefund(call);
  };
  const rule = await one({ refund, only: ["refund-limit"] });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});

test("a violation counts even when the order keeps changing", async () => {
  let reads = 0;
  let busy = false;
  const read = async (owner, order) => {
    const state = await shop.read(owner, order);
    busy = state.refunds.length > 0;
    return busy ? { ...state, views: ++reads } : state;
  };
  const rule = await one({ fault: "F4", only: ["refund-limit"], spec: { read } });
  assert.equal(rule.status, "FAIL", rule.reason);
});

test("a violation counts even when explain() is missing", async () => {
  const rule = await one({ fault: "F4", ...withRule("refund-limit", { explain: undefined }) });
  assert.equal(rule.status, "FAIL", rule.reason);
});
