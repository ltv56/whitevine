import assert from "node:assert/strict";
import { test } from "node:test";
import { faults } from "../examples/refund/faults.mjs";
import { checkApp } from "./helpers.mjs";

// The rule each broken app must fail. It may fail others too.
const expected = {
  F1: "refund-owner",
  F2: "refund-owner",
  F3: "refund-owner",
  F4: "refund-limit",
  F5: "refund-limit",
  F6: "refund-limit",
  F7: "refund-limit",
  F8: "refund-limit-concurrent",
  F9: "refund-limit-concurrent",
  F10: "refund-limit-concurrent",
};

test("every fault has an expected rule", () => {
  assert.deepEqual(Object.keys(faults), Object.keys(expected));
});

for (const [fault, id] of Object.entries(expected)) {
  test(`${fault} fails ${id}`, async () => {
    const [rule] = (await checkApp({ fault, only: [id] })).rules;
    assert.equal(rule.status, "FAIL", rule.reason);
  });
}

test("an order that never stops changing is inconclusive", async () => {
  const timers = [];
  const refund = async ({ order, body }) => {
    if (order.refunds.length || body.amount > order.paid) return [409, {}];
    order.refunds.push({ id: 1, amount: body.amount });
    timers.push(setInterval(() => (order.touched = (order.touched ?? 0) + 1), 20));
    return [201, {}];
  };
  const report = await checkApp({ refund, only: ["refund-limit"] });
  timers.forEach(clearInterval);
  assert.equal(report.rules[0].status, "INCONCLUSIVE");
  assert.match(report.rules[0].reason, /still changing/);
});
