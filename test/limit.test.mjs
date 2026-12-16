import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApp } from "./helpers.mjs";

test("the correct app keeps refunds within the payment", async () => {
  const report = await checkApp({ only: ["refund-limit"] });
  assert.equal(report.rules[0].status, "PASS");
});

test("an app with no limit check fails", async () => {
  const report = await checkApp({ fault: "F4", only: ["refund-limit"] });
  assert.equal(report.rules[0].status, "FAIL");
  assert.match(report.rules[0].reason, /15000/);
});
