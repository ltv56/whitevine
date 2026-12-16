import { startApp } from "../examples/refund/app.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";

// Starts the sample app on a free port, checks it, stops it. `fault` or `refund`
// swaps the refund handler, `spec` overrides parts of the shop's rules file.
export async function checkApp({ fault, refund = faults[fault], only, spec = {} } = {}) {
  if (fault && !faults[fault]) throw new Error(`no fault ${fault}`);
  const app = await startApp({ refund });
  try {
    const all = spec.rules ?? shop.rules;
    const rules = only ? all.filter((rule) => only.includes(rule.id)) : all;
    return await check({ ...shop, ...spec, rules }, { base: app.base });
  } finally {
    await app.close();
  }
}
