// Sender that hands the requests to Race The Web 2.0.1, run in its API mode, and
// reads back what the tool itself reports: the distinct responses and how many
// requests produced each one.
//
// The tool's behaviour that matters here (from its source, racer.go):
// - every request gets its own goroutine, transport and TCP connection, with no
//   barrier that releases them together
// - two responses are the same when status, body and content length are equal
// - it knows nothing about the database
// - the API listens on 127.0.0.1:8000, which can't be changed
// - request errors are printed, not returned, so they show up as missing responses
// - it splits headers at ":" and cookies at "=" and silently keeps only the middle
//   piece, so values containing those characters are refused here instead
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lock } from "../../runner/lib/lock.mjs";
import { countUnique } from "../../runner/lib/node-sender.mjs";
import { ensureInstalled } from "./install.mjs";

const API = "http://127.0.0.1:8000";
// /start returns when every request of the race has an answer or failed; a target
// that never answers would otherwise hold the run forever.
const API_TIMEOUT_MS = 120_000;

const listening = () =>
  fetch(`${API}/get/config`, { signal: AbortSignal.timeout(2000) }).then(
    () => true,
    () => false,
  );

async function post(route, body) {
  const res = await fetch(API + route, {
    method: "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Race The Web ${route} -> HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function toTarget({ method, url, headers = {}, body = "" }) {
  const cookies = [];
  const lines = [];
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "cookie") {
      for (const pair of value.split(/;\s*/).filter(Boolean)) {
        if (pair.split("=").length !== 2) throw new Error(`Race The Web would truncate the cookie "${pair.slice(0, 40)}"`);
        cookies.push(pair);
      }
    } else {
      if (value.includes(":")) throw new Error(`Race The Web would truncate the "${name}" header at ":"`);
      lines.push(`${name}: ${value}`);
    }
  }
  return { method, url, body, cookies, headers: lines, redirects: false };
}

// The tool sends the same count to every target, so the requests must be all
// identical (one target, count N) or all different (N targets, count 1).
function plan(requests) {
  const distinct = new Set(requests.map((r) => JSON.stringify(r))).size;
  if (distinct === 1) return { count: requests.length, targets: [toTarget(requests[0])] };
  if (distinct === requests.length) return { count: 1, targets: requests.map(toTarget) };
  throw new Error("Race The Web needs requests that are all identical or all distinct");
}

async function race({ count, targets }) {
  await post("/set/config", { count, verbose: false, requests: targets });
  const groups = (await post("/start")) ?? [];
  const responses = groups.flatMap((g) =>
    Array.from({ length: g.Count }, () => ({ status: g.Response.StatusCode, length: g.Response.Length, body: g.Response.Body })),
  );
  return { responses, unique: groups.length, missing: count * targets.length - responses.length };
}

export async function raceTheWebSender() {
  // the lock closes the gap between "nothing listens" and the spawn, when two runs start together
  const unlockApi = await lock("race-the-web-api");
  if (await listening()) {
    await unlockApi();
    throw new Error(`something already listens on ${API}, the fixed address of Race The Web's API`);
  }

  const exe = await ensureInstalled();
  const child = spawn(exe, [], { stdio: "ignore", windowsHide: true });
  let exited = false;
  child.on("exit", () => (exited = true));

  // A child left running keeps serving the last race (test credentials included) on
  // its unauthenticated port and blocks the next run, so it goes down with this
  // process: on a failed start, on exit, and on Ctrl+C.
  const kill = () => {
    if (!exited) child.kill();
  };
  const onSignal = (signal) => {
    kill();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("exit", kill);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // the port is free only once the child is gone, so the lock waits for that
  const stop = async () => {
    const gone = exited ? undefined : once(child, "exit");
    kill();
    await gone;
    await unlockApi();
    process.off("exit", kill);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };

  for (let i = 0; !(await listening()); i++) {
    if (exited || i > 50) {
      await stop();
      throw new Error("Race The Web did not start its API");
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  return {
    name: "Race The Web 2.0.1",

    async send(requests, { sequential }) {
      if (!sequential) return race(plan(requests));
      const responses = [];
      let missing = 0;
      for (const request of requests) {
        const one = await race({ count: 1, targets: [toTarget(request)] });
        responses.push(...one.responses);
        missing += one.missing;
      }
      return { responses, unique: countUnique(responses), missing };
    },

    close: stop,
  };
}
