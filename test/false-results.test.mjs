import assert from "node:assert/strict";
import { test } from "node:test";
import { addRefund, refund as correctRefund } from "../examples/refund/app.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";
import { checkApp, startTestApp } from "./helpers.mjs";

const byId = (id) => shop.rules.find((rule) => rule.id === id);
const one = async (options) => (await checkApp(options)).rules[0];
const withRule = (id, changes) => ({ spec: { rules: [{ ...byId(id), ...changes }] } });

test("a stranger who was never signed in proves nothing", async () => {
  const login = async (http, account) =>
    account.user === "bob" ? { id: 2, headers: { authorization: "Bearer undefined" } } : shop.login(http, account);
  const rule = await one({ fault: "F1", only: ["refund-owner"], spec: { login } });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});

for (const [what, id, changes] of [
  ["no rounds", "refund-limit-concurrent", { concurrent: { input: 7_500, times: 5 } }],
  ["one request at a time", "refund-limit-concurrent", { concurrent: { input: 7_500, times: 1, rounds: 5 } }],
  ["no owner-only requests", "refund-owner", { ownerOnly: () => [] }],
  ["no tries", "refund-limit", { tries: [] }],
  ["an empty try", "refund-limit", { tries: [[]] }],
  ["two kinds of checks, of which one would be skipped", "refund-owner", { concurrent: { input: 7_500, times: 5, rounds: 5 } }],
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

test("the same person signed in twice is not a stranger", async () => {
  const login = (http) => shop.login(http, shop.users.owner);
  const rule = await one({ fault: "F1", only: ["refund-owner"], spec: { login } });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});

test("a stranger's change counts even when the order keeps changing", async () => {
  let reads = 0;
  const read = async (owner, order) => {
    const state = await shop.read(owner, order);
    return state.refunds.length ? { ...state, views: ++reads } : state;
  };
  const rule = await one({ fault: "F1", only: ["refund-owner"], spec: { read } });
  assert.equal(rule.status, "FAIL", rule.reason);
});

test("a timeout answer is not a refusal", async () => {
  const refund = async (call) => (call.order.owner === call.userId ? correctRefund(call) : [408, {}]);
  const rule = await one({ refund, only: ["refund-owner"] });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});

test("saving an input that should be refused is a violation", async () => {
  // pays out a smaller amount instead of refusing, so the total still looks fine
  const refund = async (call) => {
    if (call.body.amount <= call.order.paid) return correctRefund(call);
    return [201, addRefund(call.order, call.order.paid)];
  };
  const rule = await one({ refund, only: ["refund-limit"] });
  assert.equal(rule.status, "FAIL", rule.reason);
});

test("check() itself refuses another machine, before it signs in", async () => {
  let signedIn = false;
  const login = async () => ((signedIn = true), {});
  await assert.rejects(check({ ...shop, login }, { base: "http://whitevine.invalid" }), /only runs against this machine/);
  assert.equal(signedIn, false);
});

test("the sample app refuses amounts too large to add up exactly", async () => {
  const app = await startTestApp();
  try {
    const post = async (path, body, token) => {
      const res = await fetch(app.base + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const { token } = (await post("/login", shop.users.owner)).body;
    assert.equal((await post("/orders", { paid: 2 ** 53 }, token)).status, 400);
    const order = (await post("/orders", { paid: 100 }, token)).body;
    assert.equal((await post(`/orders/${order.id}/refunds`, { amount: 2 ** 53 }, token)).status, 400);
  } finally {
    await app.close();
  }
});

test("accepting an input that should be refused is not a pass, even when nothing is saved", async () => {
  const refund = async (call) => (call.body.amount > call.order.paid ? [201, {}] : correctRefund(call));
  const rule = await one({ refund, only: ["refund-limit"] });
  assert.equal(rule.status, "INCONCLUSIVE", rule.reason);
});
