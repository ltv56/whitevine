// Runs an app's rules against a running copy of it and says which ones held.
import { client } from "./http.mjs";

export async function check(spec, { base }) {
  const anonymous = client(base);
  const owner = client(base, await spec.login(anonymous, spec.users.owner));

  const rules = [];
  for (const rule of spec.rules) {
    rules.push({ id: rule.id, title: rule.title, ...(await checkLimit(spec, rule, owner)) });
  }
  return { rules };
}

// Sends each list of inputs one after another and looks at what the app saved.
async function checkLimit(spec, rule, owner) {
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
