import { startApp } from "../examples/refund/app.mjs";
import { faults } from "../examples/refund/faults.mjs";
import * as shop from "../examples/refund/rules.mjs";
import { check } from "../src/check.mjs";

// fetch() refuses a few ports, such as 6666, and the system may hand one out.
// Starts again until it gets a port that fetch() accepts.
export async function onUsablePort(start) {
  for (;;) {
    const server = await start();
    try {
      await fetch(server.base);
      return server;
    } catch (err) {
      await server.close();
      if (err.cause?.message !== "bad port") throw err;
    }
  }
}

export const startTestApp = (options) => onUsablePort(() => startApp(options));

// Starts the sample app on a free port, checks it, stops it. `fault` or `refund`
// swaps the refund handler, `spec` overrides parts of the shop's rules file.
export async function checkApp({ fault, refund = faults[fault], only, spec = {} } = {}) {
  if (fault && !faults[fault]) throw new Error(`no fault ${fault}`);
  const app = await startTestApp({ refund });
  try {
    const all = spec.rules ?? shop.rules;
    const rules = only ? all.filter((rule) => only.includes(rule.id)) : all;
    return await check({ ...shop, ...spec, rules }, { base: app.base });
  } finally {
    await app.close();
  }
}
