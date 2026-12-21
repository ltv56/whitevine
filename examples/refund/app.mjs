// A small shop API to try the rule checker on. Data lives in memory.
//
//   node examples/refund/app.mjs            listens on 127.0.0.1:4100
//
//   POST /login                {user, password}   -> {token, userId}
//   POST /orders               {paid}             -> 201 order
//   GET  /orders/:id                              -> 200 order (owner only)
//   POST /orders/:id/refunds   {amount, userId}   -> 201 refund, 400, 403 or 409
//
// Amounts are whole cents. userId in a refund is the customer number the shop's
// form sends along; the session decides who is asking.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { pathToFileURL } from "node:url";

const accounts = {
  alice: { userId: 1, password: "alice-demo" },
  bob: { userId: 2, password: "bob-demo" },
};

// Stands in for the payment provider: a network call of a few milliseconds.
export const gateway = () => new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10));

export const refunded = (order) => order.refunds.reduce((sum, refund) => sum + refund.amount, 0);

export function addRefund(order, amount) {
  const refund = { id: order.refunds.length + 1, amount };
  order.refunds.push(refund);
  return refund;
}

export async function refund({ order, userId, body }) {
  const { amount } = body;
  if (order.owner !== userId) return [403, { error: "not your order" }];
  if (!Number.isSafeInteger(amount) || amount <= 0) return [400, { error: "bad amount" }];
  if (refunded(order) + amount > order.paid) return [409, { error: "more than was paid" }];
  // recorded before the gateway call, so a second request already sees it
  const entry = addRefund(order, amount);
  await gateway();
  return [201, entry];
}

async function readJson(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
}

export async function startApp({ port = 0, refund: handleRefund = refund } = {}) {
  const sessions = new Map();
  const orders = new Map();

  async function route(req) {
    const path = new URL(req.url, "http://app").pathname;
    let body;
    try {
      body = await readJson(req);
    } catch {
      return [400, { error: "bad JSON" }];
    }

    if (req.method === "POST" && path === "/login") {
      const account = Object.hasOwn(accounts, body.user) && accounts[body.user];
      if (!account || account.password !== body.password) return [401, { error: "wrong login" }];
      const token = randomUUID();
      sessions.set(token, account.userId);
      return [200, { token, userId: account.userId }];
    }

    const userId = sessions.get(req.headers.authorization?.replace("Bearer ", ""));
    if (!userId) return [401, { error: "log in first" }];

    if (req.method === "POST" && path === "/orders") {
      if (!Number.isSafeInteger(body.paid) || body.paid <= 0) return [400, { error: "bad amount" }];
      const order = { id: orders.size + 1, owner: userId, paid: body.paid, refunds: [] };
      orders.set(order.id, order);
      return [201, order];
    }

    const match = path.match(/^\/orders\/(\d+)(\/refunds)?$/);
    const order = match && orders.get(Number(match[1]));
    if (!order) return [404, { error: "not found" }];
    if (req.method === "POST" && match[2]) return handleRefund({ order, userId, body });
    if (req.method === "GET" && !match[2]) {
      return order.owner === userId ? [200, order] : [403, { error: "not your order" }];
    }
    return [404, { error: "not found" }];
  }

  const server = http.createServer(async (req, res) => {
    let status, body;
    try {
      [status, body] = await route(req);
    } catch (err) {
      console.error(err);
      [status, body] = [500, { error: "internal error" }];
    }
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const app = await startApp({ port: Number(process.env.PORT ?? 4100) });
  console.log(`refund app on ${app.base}`);
}
