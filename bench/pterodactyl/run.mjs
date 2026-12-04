// CVE-2025-69198: ask for an extra allocation N times at once; the server
// should never end up with more allocations than its limit. No proxy, no
// injected delay. Exit 1 if the invariant broke in any round, 2 if the harness
// itself failed.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

process.on("uncaughtException", (err) => {
  console.error(err);
  process.exit(2);
});

const { values: opt } = parseArgs({
  options: {
    rounds: { type: "string", default: "20" },
    concurrency: { type: "string", default: "2" },
    sequential: { type: "boolean", default: false },
  },
});
const rounds = Number(opt.rounds);
const concurrency = Number(opt.concurrency);
if (!(rounds >= 1) || !(concurrency >= 2)) throw new Error("need rounds >= 1 and concurrency >= 2");

const base = `http://localhost:${process.env.APP_PORT ?? 8090}`;

const compose = (...args) =>
  execFileSync("docker", ["compose", ...args], { cwd: import.meta.dirname, encoding: "utf8" });

const seed = () => JSON.parse(compose("exec", "-T", "-u", "nginx", "app", "sh", "-c", "php /bench/seed.php"));

const sql = (query) =>
  compose("exec", "-T", "db", "mariadb", "-N", "-upterodactyl", "-pbench", "panel", "-e", query).trim();

// invariant: a server never holds more allocations than its allocation_limit
const violations = (serverId) => sql(`
  SELECT s.id, COUNT(a.id), s.allocation_limit
  FROM servers s JOIN allocations a ON a.server_id = s.id
  WHERE s.id = ${Number(serverId)}
  GROUP BY s.id, s.allocation_limit
  HAVING COUNT(a.id) > s.allocation_limit`);

const allocate = async ({ serverUuid, token }) => {
  const res = await fetch(`${base}/api/client/servers/${serverUuid}/network/allocations`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.pterodactyl.v1+json" },
  });
  await res.arrayBuffer();
  return res.status;
};

// 200 = assigned; 400 = limit reached; 429 = throttled (added by the fix). Anything else is a failure.
const EXPECTED = new Set([200, 400, 429]);

let broken = 0;
let failedRequests = 0;
for (let round = 1; round <= rounds; round++) {
  const s = seed();
  const statuses = [];
  if (opt.sequential) for (let i = 0; i < concurrency; i++) statuses.push(await allocate(s));
  else statuses.push(...(await Promise.all(Array.from({ length: concurrency }, () => allocate(s)))));

  const unexpected = statuses.filter((c) => !EXPECTED.has(c));
  failedRequests += unexpected.length;
  for (const c of unexpected) console.log(`  request failed: HTTP ${c}`);
  // nothing assigned means the harness is broken, not that the app is safe
  if (!statuses.includes(200)) throw new Error(`round ${round}: no allocation was assigned (${statuses})`);

  const rows = violations(s.serverId);
  if (rows) broken++;
  const tally = [...new Set(statuses)].sort().map((c) => `${c}x${statuses.filter((x) => x === c).length}`).join(" ");
  console.log(`round ${round}/${rounds} [${tally}] ${rows ? `FAIL server_id, allocations, limit: ${rows.replace(/\s+/g, " ")}` : "ok"}`);
}

console.log(`\ninvariant broken in ${broken}/${rounds} rounds, ${failedRequests} failed requests`);
process.exitCode = broken ? 1 : 0;
