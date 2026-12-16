import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApp } from "./helpers.mjs";

const only = ["refund-owner"];

test("only the owner can refund an order in the correct app", async () => {
  const [rule] = (await checkApp({ only })).rules;
  assert.equal(rule.status, "PASS");
});

for (const fault of ["F1", "F2", "F3"]) {
  test(`${fault} lets another user refund the order`, async () => {
    const [rule] = (await checkApp({ fault, only })).rules;
    assert.equal(rule.status, "FAIL");
    assert.match(rule.reason, /refunded 2500/);
  });
}

test("the reason says when the app refused but saved the refund anyway", async () => {
  const [rule] = (await checkApp({ fault: "F2", only })).rules;
  assert.match(rule.reason, /HTTP 403/);
});
