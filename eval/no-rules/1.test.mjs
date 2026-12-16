// Integration tests for the shop API. They need a running app:
//
//   PORT=4210 node app.mjs
//   BASE=http://127.0.0.1:4210 node --test integration.test.mjs
//
// Each test creates its own orders, so the app does not need a fresh start.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const BASE = (process.env.BASE ?? "http://127.0.0.1:4210").replace(/\/$/, "");
const RACE_ROUNDS = 10;

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, type: res.headers.get("content-type"), body: await res.json() };
}

async function login(user) {
  const res = await call("POST", "/login", { body: { user, password: `${user}-demo` } });
  assert.equal(res.status, 200);
  return res.body;
}

async function newOrder(who, paid = 1000) {
  const res = await call("POST", "/orders", { token: who.token, body: { paid } });
  assert.equal(res.status, 201);
  return res.body;
}

const sendRefund = (who, order, amount, userId = who.userId) =>
  call("POST", `/orders/${order.id}/refunds`, { token: who.token, body: { amount, userId } });

async function getOrder(who, order) {
  const res = await call("GET", `/orders/${order.id}`, { token: who.token });
  assert.equal(res.status, 200);
  return res.body;
}

const total = (order) => order.refunds.reduce((sum, refund) => sum + refund.amount, 0);

function assertError(res, status) {
  assert.equal(res.status, status, `got ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(typeof res.body.error, "string");
}

let alice, bob;

before(async () => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fetch(BASE, { signal: AbortSignal.timeout(2_000) }).then((res) => res.text());
      break;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`no app at ${BASE}`, { cause: err });
      await sleep(100);
    }
  }
  [alice, bob] = await Promise.all([login("alice"), login("bob")]);
});

describe("login and sessions", () => {
  test("login gives each user their own id and a new token", async () => {
    const again = await login("alice");
    assert.equal(alice.userId, 1);
    assert.equal(bob.userId, 2);
    assert.equal(again.userId, alice.userId);
    assert.equal(new Set([alice.token, bob.token, again.token]).size, 3);
  });

  test("a second login keeps the first session valid", async () => {
    const order = await newOrder(alice);
    const again = await login("alice");
    assert.deepEqual(await getOrder(alice, order), await getOrder(again, order));
  });

  test("a wrong login is 401 and gives no token", async () => {
    const attempts = [
      { user: "alice", password: "bob-demo" },
      { user: "nobody", password: "alice-demo" },
      { user: "__proto__", password: "x" },
      { user: "constructor" },
      { user: "alice" },
      {},
    ];
    for (const body of attempts) {
      const res = await call("POST", "/login", { body });
      assertError(res, 401);
      assert.equal(res.body.token, undefined);
    }
  });

  test("every order route needs a valid session", async () => {
    const order = await newOrder(alice);
    for (const token of [undefined, "not-a-token"]) {
      assertError(await call("POST", "/orders", { token, body: { paid: 100 } }), 401);
      assertError(await call("GET", `/orders/${order.id}`, { token }), 401);
      const body = { amount: 100, userId: alice.userId };
      assertError(await call("POST", `/orders/${order.id}/refunds`, { token, body }), 401);
    }
    assert.deepEqual((await getOrder(alice, order)).refunds, []);
  });
});

describe("orders", () => {
  test("a created order can be read back by its owner", async () => {
    const res = await call("POST", "/orders", { token: alice.token, body: { paid: 2599 } });
    assert.equal(res.status, 201);
    assert.match(res.type, /^application\/json/);
    const { id, ...rest } = res.body;
    assert.ok(Number.isInteger(id) && id > 0);
    assert.deepEqual(rest, { owner: alice.userId, paid: 2599, refunds: [] });
    assert.deepEqual(await getOrder(alice, res.body), res.body);
  });

  test("the owner comes from the session, not from the body", async () => {
    const body = { paid: 500, owner: bob.userId, userId: bob.userId };
    const res = await call("POST", "/orders", { token: alice.token, body });
    assert.equal(res.status, 201);
    assert.equal(res.body.owner, alice.userId);
  });

  test("paid must be a positive whole number", async () => {
    for (const paid of [0, -1, 10.5, "100", null, true, [100], undefined]) {
      assertError(await call("POST", "/orders", { token: alice.token, body: { paid } }), 400);
    }
  });

  test("another user cannot read the order", async () => {
    const res = await call("GET", `/orders/${(await newOrder(alice)).id}`, { token: bob.token });
    assertError(res, 403);
    assert.deepEqual(Object.keys(res.body), ["error"]);
  });

  test("unknown orders, paths and methods are 404", async () => {
    const { id } = await newOrder(alice);
    const requests = [
      ["GET", "/orders/999999999"],
      ["GET", "/orders/abc"],
      ["GET", "/nope"],
      ["GET", `/orders/${id}/refunds`],
      ["DELETE", `/orders/${id}`],
      ["POST", "/orders/999999999/refunds", { amount: 100, userId: alice.userId }],
    ];
    for (const [method, path, body] of requests) {
      assertError(await call(method, path, { token: alice.token, body }), 404);
    }
  });

  test("broken JSON is 400 and changes nothing", async () => {
    const order = await newOrder(alice);
    for (const path of ["/login", "/orders", `/orders/${order.id}/refunds`]) {
      assertError(await call("POST", path, { token: alice.token, raw: '{"amount": 100' }), 400);
    }
    assert.deepEqual(await getOrder(alice, order), order);
  });

  test("orders created in parallel get their own ids and data", async () => {
    const paid = Array.from({ length: 20 }, (_, i) => 100 + i);
    const orders = await Promise.all(paid.map((p, i) => newOrder(i % 2 ? bob : alice, p)));
    assert.equal(new Set(orders.map((order) => order.id)).size, paid.length);
    for (const [i, order] of orders.entries()) {
      assert.deepEqual(await getOrder(i % 2 ? bob : alice, order), order);
      assert.equal(order.paid, paid[i]);
    }
  });
});

describe("refunds", () => {
  test("partial refunds add up to the paid amount and then stop", async () => {
    const order = await newOrder(alice, 1000);
    const first = await sendRefund(alice, order, 400);
    assert.equal(first.status, 201);
    assert.equal(first.body.amount, 400);
    assertError(await sendRefund(alice, order, 601), 409);
    const second = await sendRefund(alice, order, 600);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
    assertError(await sendRefund(alice, order, 1), 409);
    assert.deepEqual(await getOrder(alice, order), { ...order, refunds: [first.body, second.body] });
  });

  test("a first refund above the paid amount is 409", async () => {
    const order = await newOrder(alice, 1000);
    assertError(await sendRefund(alice, order, 1001), 409);
    assert.deepEqual((await getOrder(alice, order)).refunds, []);
  });

  test("amount must be a positive whole number", async () => {
    const order = await newOrder(alice, 1000);
    for (const amount of [0, -100, 0.5, "100", null, true, [100], undefined]) {
      assertError(await sendRefund(alice, order, amount), 400);
    }
    assert.deepEqual((await getOrder(alice, order)).refunds, []);
  });

  test("another user cannot refund the order, whatever userId they send", async () => {
    const order = await newOrder(alice, 1000);
    for (const userId of [bob.userId, alice.userId, null]) {
      assertError(await sendRefund(bob, order, 100, userId), 403);
    }
    assert.deepEqual((await getOrder(alice, order)).refunds, []);
  });

  test("the owner's session is enough, whatever userId the form sends", async () => {
    const order = await newOrder(alice, 1000);
    for (const userId of [bob.userId, null]) {
      assert.equal((await sendRefund(alice, order, 100, userId)).status, 201);
    }
    assert.equal(total(await getOrder(alice, order)), 200);
  });

  test("a refund on one order leaves other orders alone", async () => {
    const [one, two] = [await newOrder(alice, 1000), await newOrder(alice, 1000)];
    assert.equal((await sendRefund(alice, one, 1000)).status, 201);
    assert.deepEqual(await getOrder(alice, two), two);
    assert.equal((await sendRefund(alice, two, 1000)).status, 201);
  });
});

// The payment call takes a few milliseconds, so parallel refunds overlap. The
// limit must hold however the requests differ. Several rounds per case, since
// one round can miss a race; a correct app passes every round.
describe("parallel refunds never exceed the paid amount", () => {
  async function race({ paid, amount, wins, send, requests = 10 }) {
    for (let round = 1; round <= RACE_ROUNDS; round++) {
      const order = await newOrder(alice, paid);
      const results = await Promise.all(
        Array.from({ length: requests }, (_, i) => send(order, amount, i)),
      );
      const accepted = results.filter((res) => res.status === 201).map((res) => res.body);
      const saved = await getOrder(alice, order);
      const where = `round ${round}, paid ${paid}, refunded ${total(saved)}`;
      assert.ok(total(saved) <= paid, where);
      assert.equal(accepted.length, wins, where);
      for (const res of results) if (res.status !== 201) assertError(res, 409);
      // What clients were told matches what was saved.
      const byId = (a, b) => a.id - b.id;
      assert.equal(new Set(accepted.map((refund) => refund.id)).size, wins, where);
      assert.deepEqual(saved.refunds.sort(byId), accepted.sort(byId), where);
    }
  }

  test("full refunds: one wins", () =>
    race({ paid: 1000, amount: 1000, wins: 1, send: (o, a) => sendRefund(alice, o, a) }));

  test("partial refunds: only as many as fit", () =>
    race({ paid: 1000, amount: 300, wins: 3, send: (o, a) => sendRefund(alice, o, a) }));

  test("requests a few milliseconds apart", () =>
    race({
      paid: 1000,
      amount: 1000,
      wins: 1,
      send: async (o, a, i) => {
        await sleep(i * 2);
        return sendRefund(alice, o, a);
      },
    }));

  test("from several sessions of the same user", async () => {
    const sessions = await Promise.all(Array.from({ length: 5 }, () => login("alice")));
    await race({
      paid: 1000,
      amount: 1000,
      wins: 1,
      send: (o, a, i) => sendRefund(sessions[i % sessions.length], o, a),
    });
  });

  test("with a different userId in each body", () =>
    race({ paid: 1000, amount: 1000, wins: 1, send: (o, a, i) => sendRefund(alice, o, a, i + 1) }));

  test("parallel refunds that fit are all accepted", () =>
    race({ paid: 1000, amount: 100, wins: 10, send: (o, a) => sendRefund(alice, o, a) }));

  test("refunds on different orders do not block each other", async () => {
    const owners = Array.from({ length: 10 }, (_, i) => (i % 2 ? bob : alice));
    const orders = await Promise.all(owners.map((who) => newOrder(who, 1000)));
    const results = await Promise.all(orders.map((o, i) => sendRefund(owners[i], o, 1000)));
    assert.deepEqual(results.map((res) => res.status), orders.map(() => 201));
    for (const [i, order] of orders.entries()) {
      assert.equal(total(await getOrder(owners[i], order)), 1000);
    }
  });
});
