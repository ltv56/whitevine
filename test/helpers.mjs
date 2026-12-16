import { startApp } from "../examples/refund/app.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as spec from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";

// Starts the sample app on a free port, checks it, stops it.
export async function checkApp({ fault, only, ...options } = {}) {
  const app = await startApp({ refund: fault && faults[fault] });
  try {
    const rules = only ? spec.rules.filter((rule) => only.includes(rule.id)) : spec.rules;
    return await check({ ...spec, rules }, { base: app.base, ...options });
  } finally {
    await app.close();
  }
}
