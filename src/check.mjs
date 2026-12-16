// Runs an app's rules against a running copy of it. Each rule gets its own result:
//
//   FAIL          the app saved something the rule forbids
//   PASS          nothing forbidden was saved, and the requests really did their work
//   INCONCLUSIVE  no violation seen, but not enough evidence to call it a pass
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { client } from "./http.mjs";

// Some apps answer first and save later, so the state has to stay the same this
// long before it counts. A write that comes even later is missed.
const QUIET_MS = 500;
const GIVE_UP_MS = 5_000;

const pass = (reason) => ({ status: "PASS", reason });
const fail = (reason) => ({ status: "FAIL", reason });
const inconclusive = (reason) => ({ status: "INCONCLUSIVE", reason });

export async function check(spec, { base }) {
  const signIn = async (account) => client(base, await spec.login(client(base), account));
  let users;
  let signInError;
  try {
    users = { owner: await signIn(spec.users.owner), other: await signIn(spec.users.other) };
  } catch (err) {
    signInError = err;
  }

  const rules = [];
  for (const rule of spec.rules) {
    let result;
    try {
      if (signInError) throw signInError;
      result = await checkFor(rule)(spec, rule, users);
    } catch (err) {
      result = inconclusive(err.message);
    }
    rules.push({ id: rule.id, title: rule.title, ...result });
  }
  return { rules };
}

function checkFor(rule) {
  if (rule.ownerOnly) return checkOwnerOnly;
  return rule.concurrent ? checkTogether : checkOneByOne;
}

const outcome = (res) => res.error ?? `HTTP ${res.status}`;

// No answer, a crash or a rate limit says nothing about the rule.
const unclear = (res) => Boolean(res.error) || res.status >= 500 || res.status === 429;

function holds(rule, state) {
  const answer = rule.holds(state);
  if (typeof answer !== "boolean") throw new Error(`holds() of ${rule.id} gave ${answer}, not true or false`);
  return answer;
}

async function settled(spec, owner, resource) {
  const started = performance.now();
  let state = await spec.read(owner, resource);
  let since = performance.now();
  while (performance.now() - since < QUIET_MS) {
    if (performance.now() - started > GIVE_UP_MS) throw new Error(`the state was still changing after ${GIVE_UP_MS} ms`);
    await sleep(50);
    const next = await spec.read(owner, resource);
    if (!isDeepStrictEqual(state, next)) {
      state = next;
      since = performance.now();
    }
  }
  return state;
}

// A fresh resource that the rule holds for, before anything is sent.
async function start(spec, rule, owner) {
  const resource = await spec.setup(owner);
  const before = await spec.read(owner, resource);
  if (rule.holds && !holds(rule, before)) throw new Error(`already broken before any request: ${rule.explain(before)}`);
  return { resource, before };
}

// Another user tries what only the owner may do. What the app saved decides, not
// what it answered. The owner sends the same first, to show the request is valid.
async function checkOwnerOnly(spec, rule, { owner, other }) {
  const count = rule.ownerOnly(await spec.setup(owner)).length;
  for (let i = 0; i < count; i++) {
    const own = await start(spec, rule, owner);
    const ownRes = await rule.action(owner, own.resource, rule.ownerOnly(own.resource)[i]);
    if (isDeepStrictEqual(own.before, await settled(spec, owner, own.resource))) {
      return inconclusive(`the app saved nothing when the owner sent the request (${outcome(ownRes)})`);
    }

    const { resource, before } = await start(spec, rule, owner);
    const input = rule.ownerOnly(resource)[i];
    const res = await rule.action(other, resource, input);
    const after = await settled(spec, owner, resource);
    if (!isDeepStrictEqual(before, after)) {
      return fail(`another user sent ${JSON.stringify(input)}, got ${outcome(res)}: ${rule.explain(after)}`);
    }
    if (unclear(res) || res.status < 400) {
      return inconclusive(`another user changed nothing, but got ${outcome(res)} instead of a refusal`);
    }
  }
  return pass(`another user changed nothing in ${count} tries`);
}

// Sends each list of inputs one after another.
async function checkOneByOne(spec, rule, { owner }) {
  let saved = false;
  let doubt;
  for (const inputs of rule.tries) {
    const { resource, before } = await start(spec, rule, owner);
    const responses = [];
    for (const input of inputs) responses.push(await rule.action(owner, resource, input));
    const state = await settled(spec, owner, resource);
    if (!holds(rule, state)) return fail(`after ${inputs.join(", ")} one by one: ${rule.explain(state)}`);
    saved ||= !isDeepStrictEqual(before, state);
    doubt ??= responses.find(unclear);
  }
  if (doubt) return inconclusive(`no violation, but a request got ${outcome(doubt)}`);
  if (!saved) return inconclusive("the app saved nothing in any try");
  return pass(`no violation in ${rule.tries.length} tries`);
}

// Overlap is measured on our side. It shows the requests were open at the same
// time, not that the app worked on them at the same time.
const overlapped = (responses) =>
  Math.max(...responses.map((res) => res.started)) < Math.min(...responses.map((res) => res.ended));

// Sends the same input several times at once, on a fresh resource each round.
async function checkTogether(spec, rule, { owner }) {
  const { input, times, rounds } = rule.concurrent;
  let doubt;
  for (let round = 1; round <= rounds; round++) {
    const { resource, before } = await start(spec, rule, owner);
    const responses = await Promise.all(Array.from({ length: times }, () => rule.action(owner, resource, input)));
    const state = await settled(spec, owner, resource);
    if (!holds(rule, state)) return fail(`round ${round}, ${times} times ${input} at once: ${rule.explain(state)}`);
    const bad = responses.find(unclear);
    if (bad) doubt ??= `a request got ${outcome(bad)}`;
    if (isDeepStrictEqual(before, state)) doubt ??= "the app saved nothing";
    if (!overlapped(responses)) doubt ??= "the requests did not overlap";
    if (doubt) return inconclusive(`no violation, but in round ${round} ${doubt}`);
  }
  return pass(`no violation in ${rounds} rounds of ${times} requests at once`);
}
