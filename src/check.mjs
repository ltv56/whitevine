// Runs an app's rules against a running copy of it and says which ones held.
import { isDeepStrictEqual } from "node:util";
import { client } from "./http.mjs";

export async function check(spec, { base }) {
  const signIn = async (account) => client(base, await spec.login(client(base), account));
  const users = { owner: await signIn(spec.users.owner), other: await signIn(spec.users.other) };

  const rules = [];
  for (const rule of spec.rules) {
    rules.push({ id: rule.id, title: rule.title, ...(await checkFor(rule)(spec, rule, users)) });
  }
  return { rules };
}

function checkFor(rule) {
  if (rule.ownerOnly) return checkOwnerOnly;
  return rule.concurrent ? checkTogether : checkOneByOne;
}

const outcome = (res) => res.error ?? `HTTP ${res.status}`;

// Another user tries what only the owner may do. What the app saved decides, not
// what it answered.
async function checkOwnerOnly(spec, rule, { owner, other }) {
  const count = rule.ownerOnly(await spec.setup(owner)).length;
  for (let i = 0; i < count; i++) {
    const resource = await spec.setup(owner);
    const input = rule.ownerOnly(resource)[i];
    const before = await spec.read(owner, resource);
    const res = await rule.action(other, resource, input);
    const after = await spec.read(owner, resource);
    if (!isDeepStrictEqual(before, after)) {
      return { status: "FAIL", reason: `another user sent ${JSON.stringify(input)}, got ${outcome(res)}: ${rule.explain(after)}` };
    }
  }
  return { status: "PASS", reason: `another user changed nothing in ${count} tries` };
}

// Sends each list of inputs one after another and looks at what the app saved.
async function checkOneByOne(spec, rule, { owner }) {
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
async function checkTogether(spec, rule, { owner }) {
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
