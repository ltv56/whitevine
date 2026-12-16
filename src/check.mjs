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

const LOCAL = ["127.0.0.1", "localhost", "[::1]"];

// The checks try to break the app's rules, so never aim them at a live one.
function localBase(text) {
  const url = new URL(text);
  if (!LOCAL.includes(url.hostname)) throw new Error(`whitevine only runs against this machine, not ${url.hostname}`);
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export async function check(spec, options) {
  const base = localBase(options.base);
  const signIn = async (account) => {
    const session = await spec.login(client(base), account);
    return { ...client(base, session), id: session.id };
  };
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
      checkShape(rule);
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

// A typo in the rules file must not turn into a rule that sends nothing and passes.
function checkShape(rule) {
  const kinds = ["ownerOnly", "concurrent", "tries"].filter((kind) => rule[kind]);
  if (kinds.length > 1) throw new Error(`split this into one rule each for ${kinds.join(" and ")}`);
  if (rule.refused && !rule.tries) throw new Error("refused only works together with tries");
  if (rule.concurrent) {
    const { times, rounds } = rule.concurrent;
    if (!Number.isInteger(times) || times < 2) throw new Error("concurrent.times has to be 2 or more");
    if (!Number.isInteger(rounds) || rounds < 1) throw new Error("concurrent.rounds has to be 1 or more");
  } else if (!rule.ownerOnly) {
    if (!rule.tries?.length || rule.tries.some((inputs) => !inputs.length)) throw new Error("tries has to list some inputs");
  }
}

const outcome = (res) => res.error ?? `HTTP ${res.status}`;

// No answer, a crash, a rate limit or a lost login says nothing about the rule.
const unclear = (res) => Boolean(res.error) || res.status >= 500 || [401, 408, 429].includes(res.status);

function holds(rule, state) {
  const answer = rule.holds(state);
  if (typeof answer !== "boolean") throw new Error(`holds() of ${rule.id} gave ${answer}, not true or false`);
  return answer;
}

// A broken explain() may cost us the wording, never the result.
function explain(rule, state) {
  try {
    return rule.explain(state);
  } catch {
    return JSON.stringify(state);
  }
}

// Reads until nothing changes any more. `quiet` is false when that never happened.
async function settled(spec, user, resource) {
  const started = performance.now();
  let state = await spec.read(user, resource);
  let since = performance.now();
  while (performance.now() - since < QUIET_MS) {
    if (performance.now() - started > GIVE_UP_MS) return { state, quiet: false };
    await sleep(50);
    const next = await spec.read(user, resource);
    if (!isDeepStrictEqual(state, next)) {
      state = next;
      since = performance.now();
    }
  }
  return { state, quiet: true };
}

const RESTLESS = `the state was still changing after ${GIVE_UP_MS} ms`;

// A fresh resource that the rule holds for, before anything is sent.
async function start(spec, rule, user) {
  const resource = await spec.setup(user);
  const { state: before, quiet } = await settled(spec, user, resource);
  if (!quiet) throw new Error(`before any request, ${RESTLESS}`);
  if (rule.holds && !holds(rule, before)) throw new Error(`already broken before any request: ${explain(rule, before)}`);
  return { resource, before };
}

// Says why a user's own request did nothing, or undefined when it worked.
async function ownRequestProblem(spec, rule, user, i) {
  const { resource, before } = await start(spec, rule, user);
  const res = await rule.action(user, resource, rule.ownerOnly(resource)[i]);
  const { state } = await settled(spec, user, resource);
  if (isDeepStrictEqual(before, state)) return `saved nothing (${outcome(res)})`;
}

// Another user tries what only the owner may do. What the app saved decides, not
// what it answered. Both users first do it on something of their own: that shows
// the request is valid and the other user is really signed in.
async function checkOwnerOnly(spec, rule, { owner, other }) {
  if (owner.id === undefined || other.id === undefined) return inconclusive("login() has to return each user's id");
  if (owner.id === other.id) return inconclusive(`both users signed in as ${owner.id}`);
  const count = rule.ownerOnly(await spec.setup(owner)).length;
  if (count === 0) return inconclusive("ownerOnly lists no requests");
  const strangerProblem = await ownRequestProblem(spec, rule, other, 0);
  let doubt = strangerProblem && `the app ${strangerProblem} when the other user acted on their own`;
  for (let i = 0; i < count; i++) {
    const ownerProblem = await ownRequestProblem(spec, rule, owner, i);
    if (ownerProblem) doubt ??= `the app ${ownerProblem} when the owner sent the request`;

    const { resource, before } = await start(spec, rule, owner);
    const input = rule.ownerOnly(resource)[i];
    const res = await rule.action(other, resource, input);
    const { state: after } = await settled(spec, owner, resource);
    if (!isDeepStrictEqual(before, after)) {
      return fail(`another user sent ${JSON.stringify(input)}, got ${outcome(res)}: ${explain(rule, after)}`);
    }
    if (unclear(res) || res.status < 400) doubt ??= `another user got ${outcome(res)} instead of a refusal`;
  }
  if (doubt) return inconclusive(`no violation, but ${doubt}`);
  return pass(`another user changed nothing in ${count} tries`);
}

// Sends each list of inputs one after another. Every try has to save something to
// count, and an input listed in `refused` must not.
async function checkOneByOne(spec, rule, { owner }) {
  let doubt;
  for (const inputs of [...rule.tries, ...(rule.refused ?? []).map((input) => [input])]) {
    const { resource, before } = await start(spec, rule, owner);
    const responses = [];
    for (const input of inputs) responses.push(await rule.action(owner, resource, input));
    const { state, quiet } = await settled(spec, owner, resource);
    if (!holds(rule, state)) return fail(`after ${inputs.join(", ")} one by one: ${explain(rule, state)}`);
    const saved = !isDeepStrictEqual(before, state);
    const shouldSave = rule.tries.includes(inputs);
    if (saved && !shouldSave) return fail(`${inputs[0]} should be refused, but the app saved something: ${explain(rule, state)}`);
    const bad = responses.find(unclear);
    if (bad) doubt ??= `a request got ${outcome(bad)}`;
    if (!quiet) doubt ??= RESTLESS;
    if (!saved && shouldSave) doubt ??= `the app saved nothing for ${inputs.join(", ")}`;
    if (!shouldSave && responses[0].status < 400) doubt ??= `${inputs[0]} got ${outcome(responses[0])} instead of a refusal`;
  }
  if (doubt) return inconclusive(`no violation, but ${doubt}`);
  return pass(`no violation in ${rule.tries.length + (rule.refused?.length ?? 0)} tries`);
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
    // opens the connections, so the requests don't each wait for a new one
    await Promise.all(Array.from({ length: times }, () => spec.read(owner, resource)));
    const responses = await Promise.all(Array.from({ length: times }, () => rule.action(owner, resource, input)));
    const { state, quiet } = await settled(spec, owner, resource);
    if (!holds(rule, state)) return fail(`round ${round}, ${times} times ${input} at once: ${explain(rule, state)}`);
    const bad = responses.find(unclear);
    if (bad) doubt ??= `in round ${round} a request got ${outcome(bad)}`;
    if (!quiet) doubt ??= `in round ${round} ${RESTLESS}`;
    if (isDeepStrictEqual(before, state)) doubt ??= `in round ${round} the app saved nothing`;
    if (!overlapped(responses)) doubt ??= `in round ${round} the requests did not overlap`;
  }
  if (doubt) return inconclusive(`no violation, but ${doubt}`);
  return pass(`no violation in ${rounds} rounds of ${times} requests at once`);
}
