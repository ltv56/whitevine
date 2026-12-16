// The plain sender: one fetch per request, all at once or one after another.
// Every sender returns { responses, unique, missing }: the responses in any order
// (each { status, body } or { error }), how many distinct ones there were, and how
// many requests got no response at all.
// Race The Web also reports a length (-1 for a chunked reply) and counts it in a
// response's identity, so its sequential rounds are counted the same way.
export const countUnique = (responses) =>
  new Set(responses.filter((r) => !r.error).map((r) => `${r.status}\0${r.length ?? ""}\0${r.body}`)).size;

// A request with no answer by then counts as failed, instead of holding the round
// (and the run) forever.
const REQUEST_TIMEOUT_MS = 30_000;

async function one({ method, url, headers, body }) {
  try {
    const res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    return { error: String(err?.cause?.message ?? err?.message ?? err) };
  }
}

export function nodeSender() {
  return {
    name: "node fetch",

    async send(requests, { sequential }) {
      let responses;
      if (sequential) {
        responses = [];
        for (const request of requests) responses.push(await one(request));
      } else {
        responses = await Promise.all(requests.map(one));
      }
      return { responses, unique: countUnique(responses), missing: 0 };
    },

    close() {},
  };
}
