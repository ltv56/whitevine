// Runs an app's rules against a running copy of it and says which ones held.
import { client } from "./http.mjs";

export async function check(spec, { base }) {
  const anonymous = client(base);
  const owner = client(base, await spec.login(anonymous, spec.users.owner));

  const rules = [];
  for (const rule of spec.rules) {
    rules.push({ id: rule.id, title: rule.title, ...(await (rule.concurrent ? checkTogether : checkOneByOne)(spec, rule, owner)) });
  }
  return { rules };
}

// Sends each list of inputs one after another and looks at what the app saved.
async function checkOneByOne(spec, rule, owner) {
  for (const inputs of rule.tries) {
    const resource = await spec.setup(owner);
    for (const input of inputs) await rule.action(owner, resource, input);
    const state = await spec.read(owner, resource);
    if (!rule.holds(state)) {
      return { status: "FAIL", reason: `after ${inputs.join(", ")} one by one: ${rule.explain(state)}` };
    }
  }
  return { status: "PASS", reason: `no violation in ${rule.tries.length} tries` };
}

// Sends the same input several times at once, on a fresh resource each round.
async function checkTogether(spec, rule, owner) {
  const { input, times, rounds } = rule.concurrent;
  for (let round = 1; round <= rounds; round++) {
    const resource = await spec.setup(owner);
    await Promise.all(Array.from({ length: times }, () => rule.action(owner, resource, input)));
    const state = await spec.read(owner, resource);
    if (!rule.holds(state)) {
      return { status: "FAIL", reason: `round ${round}, ${times} times ${input} at once: ${rule.explain(state)}` };
    }
  }
  return { status: "PASS", reason: `no violation in ${rounds} rounds of ${times} requests at once` };
}
