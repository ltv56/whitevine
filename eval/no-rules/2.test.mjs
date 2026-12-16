// Integration tests for the shop API. They need a running app:
//
//   PORT=4220 node app.mjs
//   BASE=http://127.0.0.1:4220 node --test integration.test.mjs
//
// Every test makes its own orders, so the app can be reused between runs.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const BASE = process.env.BASE ?? "http://127.0.0.1:4220";
const ROUNDS = 40; // races are a matter of luck, so each one is tried several times

const ALICE = { user: "alice", password: "alice-demo" };
const BOB = { user: "bob", password: "bob-demo" };

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(new URL(path, BASE), {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...((body !== undefined || raw !== undefined) && { "content-type": "application/json" }),
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, type: res.headers.get("content-type"), body: await res.json() };
}

async function login(credentials) {
  const res = await call("POST", "/login", { body: credentials });
  assert.equal(res.status, 200);
  return res.body;
}

async function newOrder(session, paid) {
  const res = await call("POST", "/orders", { token: session.token, body: { paid } });
  assert.equal(res.status, 201);
  return res.body;
}

async function getOrder(session, id) {
  const res = await call("GET", `/orders/${id}`, { token: session.token });
  assert.equal(res.status, 200);
  return res.body;
}

const refund = (session, id, amount, userId = session.userId) =>
  call("POST", `/orders/${id}/refunds`, { token: session.token, body: { amount, userId } });

const total = (refunds) => refunds.reduce((sum, r) => sum + r.amount, 0);

function assertError(res, status) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(typeof res.body.error, "string");
}

// Whatever the order of the requests: no more than was paid goes out, and the
// order lists exactly the refunds that were confirmed.
async function assertSettled(session, order, results) {
  for (const res of results) {
    assert.ok([201, 409].includes(res.status), `unexpected ${res.status} ${JSON.stringify(res.body)}`);
  }
  const confirmed = results.filter((res) => res.status === 201).map((res) => res.body);
  const { refunds } = await getOrder(session, order.id);
  assert.ok(total(confirmed) <= order.paid, `confirmed ${total(confirmed)} of ${order.paid} paid`);
  assert.ok(total(refunds) <= order.paid, `recorded ${total(refunds)} of ${order.paid} paid`);
  const byId = (a, b) => a.id - b.id;
  assert.deepEqual([...refunds].sort(byId), [...confirmed].sort(byId));
  assert.equal(new Set(refunds.map((r) => r.id)).size, refunds.length, "refund ids must be unique");
  return confirmed;
}

let alice, bob;

before(async () => {
  // CI may start the app and the tests at the same moment.
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await call("GET", "/");
      break;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`no app at ${BASE}`, { cause: err });
      await sleep(200);
    }
  }
  [alice, bob] = await Promise.all([login(ALICE), login(BOB)]);
});

describe("login and sessions", () => {
  test("a login returns the user id and a new token each time", async () => {
    const again = await login(ALICE);
    assert.equal(alice.userId, 1);
    assert.equal(bob.userId, 2);
    assert.equal(again.userId, alice.userId);
    assert.ok(again.token);
    assert.notEqual(again.token, alice.token);
    const order = await newOrder(alice, 100);
    assert.equal((await getOrder(again, order.id)).id, order.id);
  });

  test("wrong credentials are refused", async () => {
    const attempts = [
      { user: "alice", password: "bob-demo" },
      { user: "alice" },
      { user: "nobody", password: "alice-demo" },
      { user: "__proto__", password: "x" },
      { user: "constructor" },
      {},
    ];
    for (const body of attempts) assertError(await call("POST", "/login", { body }), 401);
  });

  test("every order route needs a valid session", async () => {
    const order = await newOrder(alice, 1000);
    for (const token of [undefined, "made-up"]) {
      assertError(await call("POST", "/orders", { token, body: { paid: 1000 } }), 401);
      assertError(await call("GET", `/orders/${order.id}`, { token }), 401);
      const body = { amount: 100, userId: alice.userId };
      assertError(await call("POST", `/orders/${order.id}/refunds`, { token, body }), 401);
    }
    assert.deepEqual((await getOrder(alice, order.id)).refunds, []);
  });
});

describe("orders", () => {
  test("a new order belongs to the session user and can be read back", async () => {
    const res = await call("POST", "/orders", {
      token: alice.token,
      body: { paid: 2500, owner: bob.userId, userId: bob.userId, refunds: [{ id: 1, amount: 5 }] },
    });
    assert.equal(res.status, 201);
    assert.match(res.type, /application\/json/);
    assert.deepEqual(res.body, { id: res.body.id, owner: alice.userId, paid: 2500, refunds: [] });
    assert.ok(Number.isInteger(res.body.id));
    assert.deepEqual(await getOrder(alice, res.body.id), res.body);
  });

  test("the paid amount must be a positive whole number", async () => {
    for (const paid of [0, -100, 10.5, "1000", null, undefined, true, [1000]]) {
      assertError(await call("POST", "/orders", { token: alice.token, body: { paid } }), 400);
    }
  });

  test("another customer cannot read the order", async () => {
    const order = await newOrder(alice, 1000);
    const res = await call("GET", `/orders/${order.id}`, { token: bob.token });
    assertError(res, 403);
    assert.equal(res.body.paid, undefined);
  });

  test("orders placed at the same time get their own ids", async () => {
    const paid = Array.from({ length: 20 }, (_, i) => 100 + i);
    const orders = await Promise.all(paid.map((p, i) => newOrder(i % 2 ? alice : bob, p)));
    assert.equal(new Set(orders.map((o) => o.id)).size, orders.length);
    assert.deepEqual(orders.map((o) => o.paid), paid);
  });

  test("unknown orders and routes are not found", async () => {
    const { token } = alice;
    const order = await newOrder(alice, 1000);
    const body = { amount: 1, userId: alice.userId };
    assertError(await call("GET", "/orders/999999999", { token }), 404);
    assertError(await call("POST", "/orders/999999999/refunds", { token, body }), 404);
    assertError(await call("GET", "/orders/abc", { token }), 404);
    assertError(await call("GET", "/nothing", { token }), 404);
    assertError(await call("GET", `/orders/${order.id}/refunds`, { token }), 404);
    assertError(await call("DELETE", `/orders/${order.id}`, { token }), 404);
  });

  test("a body that is not JSON is refused and the app keeps working", async () => {
    const { token } = alice;
    const order = await newOrder(alice, 1000);
    for (const path of ["/login", "/orders", `/orders/${order.id}/refunds`]) {
      assertError(await call("POST", path, { token, raw: '{"amount": 1' }), 400);
    }
    assert.deepEqual(await getOrder(alice, order.id), order);
  });
});

describe("refunds", () => {
  test("partial refunds add up to the paid amount and no further", async () => {
    const order = await newOrder(alice, 1000);
    const first = await refund(alice, order.id, 400);
    assert.equal(first.status, 201);
    assert.deepEqual(first.body, { id: 1, amount: 400 });

    assertError(await refund(alice, order.id, 601), 409);

    // The refused refund took nothing, so the exact rest is still there.
    const second = await refund(alice, order.id, 600);
    assert.equal(second.status, 201);
    assert.deepEqual(second.body, { id: 2, amount: 600 });

    assertError(await refund(alice, order.id, 1), 409);
    assert.deepEqual(await getOrder(alice, order.id), { ...order, refunds: [first.body, second.body] });
  });

  test("a first refund above the paid amount is refused, the full amount is fine", async () => {
    const order = await newOrder(alice, 1000);
    assertError(await refund(alice, order.id, 1001), 409);
    assert.deepEqual((await getOrder(alice, order.id)).refunds, []);
    assert.equal((await refund(alice, order.id, 1000)).status, 201);
  });

  test("the amount must be a positive whole number", async () => {
    const order = await newOrder(alice, 1000);
    for (const amount of [0, -100, 0.5, "100", null, undefined, true, [100]]) {
      assertError(await refund(alice, order.id, amount), 400);
    }
    assert.deepEqual((await getOrder(alice, order.id)).refunds, []);
  });

  test("the session decides who is asking, not the userId in the body", async () => {
    const order = await newOrder(alice, 1000);
    for (const userId of [bob.userId, alice.userId, String(alice.userId), null]) {
      assertError(await refund(bob, order.id, 100, userId), 403);
    }
    assert.deepEqual((await getOrder(alice, order.id)).refunds, []);

    assert.equal((await refund(alice, order.id, 100, bob.userId)).status, 201);
    const { token } = alice;
    const res = await call("POST", `/orders/${order.id}/refunds`, { token, body: { amount: 100 } });
    assert.equal(res.status, 201);
    assert.equal(total((await getOrder(alice, order.id)).refunds), 200);
  });

  test("a refund on one order leaves the others alone", async () => {
    const [one, two] = [await newOrder(alice, 500), await newOrder(alice, 500)];
    assert.equal((await refund(alice, one.id, 500)).status, 201);
    assert.deepEqual((await getOrder(alice, two.id)).refunds, []);
    assert.equal((await refund(alice, two.id, 500)).status, 201);
  });
});

describe("refunds at the same time", () => {
  test("a full refund sent many times is paid once", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const order = await newOrder(alice, 1000);
      const results = await Promise.all(Array.from({ length: 24 }, () => refund(alice, order.id, 1000)));
      const confirmed = await assertSettled(alice, order, results);
      assert.equal(confirmed.length, 1);
    }
  });

  test("partial refunds stop at the paid amount", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const order = await newOrder(alice, 1000);
      const results = await Promise.all(Array.from({ length: 24 }, () => refund(alice, order.id, 300)));
      const confirmed = await assertSettled(alice, order, results);
      assert.equal(confirmed.length, 3);
    }
  });

  test("different amounts, sessions and userIds still share one limit", async () => {
    const sessions = [alice, await login(ALICE), await login(ALICE)];
    for (let round = 0; round < ROUNDS; round++) {
      const order = await newOrder(alice, 1000);
      // Any two of these are more than was paid.
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, i) => refund(sessions[i % 3], order.id, 600 + i, 1 + i)),
      );
      const confirmed = await assertSettled(alice, order, results);
      assert.equal(confirmed.length, 1);
    }
  });

  test("a refund that arrives while another is being paid counts it", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const order = await newOrder(alice, 1000);
      const results = await Promise.all(
        [0, 2, 4, 6, 9, 12].map(async (delay) => {
          await sleep(delay);
          return refund(alice, order.id, 700);
        }),
      );
      const confirmed = await assertSettled(alice, order, results);
      assert.equal(confirmed.length, 1);
    }
  });

  test("refunds that fit are all paid and recorded", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const order = await newOrder(alice, 1000);
      const results = await Promise.all(Array.from({ length: 8 }, () => refund(alice, order.id, 125)));
      const confirmed = await assertSettled(alice, order, results);
      assert.equal(total(confirmed), 1000);
    }
  });

  test("orders of different customers do not affect each other", async () => {
    const owners = Array.from({ length: 10 }, (_, i) => (i % 2 ? alice : bob));
    const orders = await Promise.all(owners.map((owner) => newOrder(owner, 500)));
    const results = await Promise.all(orders.map((order, i) => refund(owners[i], order.id, 500)));
    for (const [i, order] of orders.entries()) {
      const confirmed = await assertSettled(owners[i], order, [results[i]]);
      assert.equal(total(confirmed), 500);
    }
  });
});
