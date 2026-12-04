// CVE-2026-71537: downgrade a service N times at once; the refund credit
// should be granted exactly once. No proxy, no injected delay.
// Exit 1 if the invariant broke in any round, 2 if the harness itself failed.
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

const base = `http://localhost:${process.env.APP_PORT ?? 8089}`;

const compose = (...args) =>
  execFileSync("docker", ["compose", ...args], { cwd: import.meta.dirname, encoding: "utf8" });

const seed = () =>
  JSON.parse(compose("exec", "-T", "-u", "nginx", "app", "php", "/bench/seed-downgrade.php"));

const sql = (query) =>
  compose("exec", "-T", "db", "mariadb", "-N", "-upaymenter", "-pbench", "paymenter", "-e", query).trim();

// invariant: one downgrade refunds at most once, so the credit never exceeds one refund
const violations = (userId, refund) => sql(`
  SELECT user_id, amount
  FROM credits
  WHERE user_id = ${Number(userId)} AND amount > ${Number(refund)}`);

const completions = (serviceId) => sql(`
  SELECT COUNT(*) FROM service_upgrades
  WHERE service_id = ${Number(serviceId)} AND status = 'completed'`);

const unescapeHtml = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function session() {
  const jar = new Map();
  async function request(url, init = {}) {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { ...init.headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const eq = pair.indexOf("=");
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }

  async function open(path, component) {
    const res = await request(base + path);
    const html = await res.text();
    if (res.status !== 200) throw new Error(`GET ${path} -> ${res.status}`);
    const config = html.match(/livewireScriptConfig = (\{.*?\});/)?.[1];
    const { csrf: token, uri } = config ? JSON.parse(config) : {};
    const snapshot = [...html.matchAll(/wire:snapshot="([^"]+)"/g)]
      .map((m) => unescapeHtml(m[1]))
      .find((s) => JSON.parse(s).memo.name === component);
    if (!token || !uri || !snapshot) throw new Error(`no Livewire component ${component} on ${path}`);

    return async (method, updates) => {
      const r = await request(base + new URL(uri, base).pathname, {
        method: "POST",
        headers: { "content-type": "application/json", "x-livewire": "" },
        body: JSON.stringify({ _token: token, components: [{ snapshot, updates, calls: [{ path: "", method, params: [] }] }] }),
      });
      const body = await r.text();
      if (r.status !== 200) throw new Error(`${method} -> ${r.status} ${body.slice(0, 300)}`);
      return JSON.parse(body);
    };
  }

  return { open };
}

let broken = 0;
let failedRequests = 0;
for (let round = 1; round <= rounds; round++) {
  const { userId, email, serviceId, downgradeProductId, refund } = seed();
  const user = session();
  const login = await user.open("/login", "auth.login");
  await login("submit", { email, password: "bench-password" });

  const call = await user.open(`/services/${serviceId}/upgrade`, "services.upgrade");
  // setting `upgrade` runs updatedUpgrade() (sets upgradeProduct), then doUpgrade() runs in the same request
  const fire = () => call("doUpgrade", { upgrade: downgradeProductId });

  const results = [];
  if (opt.sequential) for (let i = 0; i < concurrency; i++) results.push(...(await Promise.allSettled([fire()])));
  else results.push(...(await Promise.allSettled(Array.from({ length: concurrency }, fire))));
  for (const f of results.filter((x) => x.status === "rejected")) {
    failedRequests++;
    console.log(`  request failed: ${f.reason.message.split("\n")[0]}`);
  }
  // nothing completed means the harness is broken, not that the app is safe
  if (completions(serviceId) === "0") throw new Error(`round ${round}: no downgrade completed`);

  const rows = violations(userId, refund);
  if (rows) broken++;
  console.log(`round ${round}/${rounds} ${rows ? `FAIL user_id, credit (max ${refund}): ${rows.replace(/\s+/g, " ")}` : "ok"}`);
}

console.log(`\ninvariant broken in ${broken}/${rounds} rounds, ${failedRequests} failed requests`);
process.exitCode = broken ? 1 : 0;
