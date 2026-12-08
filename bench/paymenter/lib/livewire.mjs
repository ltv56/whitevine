// Minimal Livewire v3 client: keeps a cookie jar, loads a page, and returns a
// function that calls a method on one of the page's components.
const unescapeHtml = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export function session(base) {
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

// Logs in through the auth.login component and returns the session.
export async function login(base, email, password) {
  const user = session(base);
  const submit = await user.open("/login", "auth.login");
  await submit("submit", { email, password });
  return user;
}
