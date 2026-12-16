import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApp } from "./helpers.mjs";

const only = ["refund-limit-concurrent"];

test("the correct app holds the limit under concurrent refunds", async () => {
  const [rule] = (await checkApp({ only })).rules;
  assert.equal(rule.status, "PASS");
  assert.match(rule.reason, /5 rounds of 5/);
});

for (const fault of ["F8", "F9"]) {
  test(`${fault} passes one by one and fails at once`, async () => {
    const { rules } = await checkApp({ fault, only: ["refund-limit", ...only] });
    assert.deepEqual(rules.map((rule) => rule.status), ["PASS", "FAIL"]);
  });
}
