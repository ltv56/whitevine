// The plain sender: one fetch per request, all at once or one after another.
// Every sender returns { responses, unique, missing }: the responses in any order
// (each { status, body } or { error }), how many distinct ones there were, and how
// many requests got no response at all.
export const countUnique = (responses) =>
  new Set(responses.filter((r) => !r.error).map((r) => `${r.status}\0${r.body}`)).size;

async function one({ method, url, headers, body }) {
  try {
    const res = await fetch(url, { method, headers, body, redirect: "manual" });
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
