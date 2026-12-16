const TIMEOUT_MS = 10_000;

// One user's connection to the app. send() never throws: a request that got no
// answer comes back as { error }. expect() is for setup steps that must work.
export function client(base, { headers = {} } = {}) {
  async function send(method, path, body) {
    const started = performance.now();
    const done = (result) => ({ ...result, started, ended: performance.now() });
    try {
      const res = await fetch(base + path, {
        method,
        headers: { ...headers, ...(body !== undefined && { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {}
      return done({ status: res.status, body: parsed });
    } catch (err) {
      return done({ error: String(err?.cause?.code ?? err?.message ?? err) });
    }
  }

  async function expect(status, method, path, body) {
    const res = await send(method, path, body);
    if (res.status !== status) {
      throw new Error(`${method} ${path} gave ${res.error ?? `HTTP ${res.status}`}, expected ${status}`);
    }
    return res;
  }

  return { send, expect };
}
