// What Schemathesis is given for a Paymenter case. Paymenter has no OpenAPI
// description of its Livewire calls, and a Livewire call is not a resource-style
// endpoint: it is a POST whose body carries a signed snapshot of the page taken from
// the HTML that a GET returned, which no OpenAPI link can express. So the best
// description is the one operation under test, with the valid requests of the round
// pinned as the only bodies the tool may send (a random body is rejected by the
// signature check), and the session cookie passed as a header.
// The operation links to itself, the only link that can be written, so the stateful
// phase has something to chain.
export function livewireOpenApi({ requests }) {
  const first = requests[0];
  const pathname = new URL(first.url).pathname;
  const bodies = [...new Set(requests.map((r) => r.body))].map((body) => JSON.parse(body));

  const openapi = {
    openapi: "3.0.3",
    info: { title: "Paymenter Livewire update", version: "1" },
    paths: {
      [pathname]: {
        post: {
          operationId: "livewireUpdate",
          requestBody: { required: true, content: { "application/json": { schema: { enum: bodies } } } },
          responses: {
            200: {
              description: "Livewire reply",
              content: { "application/json": { schema: { type: "object" } } },
              links: { Again: { operationId: "livewireUpdate" } },
            },
            default: { description: "Any other reply" },
          },
        },
      },
    },
  };

  return {
    openapi,
    headers: { cookie: first.headers.cookie, "x-livewire": first.headers["x-livewire"] || "true" },
    target: { method: "POST", path: pathname },
  };
}
