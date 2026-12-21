// Integration tests for the shop API. Needs a running app:
//
//   PORT=4230 node app.mjs
//   BASE=http://127.0.0.1:4230 node --test integration.test.mjs
//
// Every test creates its own orders, so the app can be shared and need not be fresh.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const BASE = (process.env.BASE ?? "http://127.0.0.1:4230").replace(/\/$/, "");
const ROUNDS = 40; // a narrow race does not show up in every round

let alice, alice2, bob; // alice2 is a second session of the same customer

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(10_000),
  });
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  return { status: res.status, body: await res.json() };
}

const login = (user, password) => call("POST", "/login", { body: { user, password } });
const getOrder = (id, token = alice) => call("GET", `/orders/${id}`, { token });
const refund = (id, body, token = alice) => call("POST", `/orders/${id}/refunds`, { token, body });
const sum = (refunds) => refunds.reduce((total, { amount }) => total + amount, 0);

function assertError(res, status) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(typeof res.body.error, "string");
}

async function newOrder(paid, token = alice) {
  const res = await call("POST", "/orders", { token, body: { paid } });
  assert.equal(res.status, 201);
  return res.body;
}

async function assertRefunds(id, amounts) {
  const { status, body } = await getOrder(id);
  assert.equal(status, 200);
  assert.deepEqual(body.refunds.map(({ amount }) => amount), amounts);
}

async function waitForApp() {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fetch(BASE, { signal: AbortSignal.timeout(1_000) }).then((res) => res.text());
      return;
    } catch (cause) {
      if (Date.now() > deadline) throw new Error(`no app at ${BASE}`, { cause });
      await sleep(100);
    }
  }
}

before(async () => {
  await waitForApp();
  const logins = await Promise.all([
    login("alice", "alice-demo"), login("alice", "alice-demo"), login("bob", "bob-demo"),
  ]);
  for (const { status } of logins) assert.equal(status, 200);
  [alice, alice2, bob] = logins.map(({ body }) => body.token);
});

describe("login and sessions", () => {
  test("returns the customer's id and a new token each time", async () => {
    const [first, second, other] = [
      await login("alice", "alice-demo"), await login("alice", "alice-demo"), await login("bob", "bob-demo"),
    ];
    assert.deepEqual([first.status, first.body.userId], [200, 1]);
    assert.deepEqual([other.status, other.body.userId], [200, 2]);
    assert.ok(first.body.token);
    assert.equal(new Set([first, second, other].map(({ body }) => body.token)).size, 3);
  });

  test("rejects wrong credentials", async () => {
    for (const body of [
      { user: "alice", password: "bob-demo" },
      { user: "alice" },
      { user: "nobody", password: "x" },
      { user: "constructor" },
      { user: "__proto__" },
      {},
    ]) assertError(await call("POST", "/login", { body }), 401);
  });

  test("every order route needs a valid token", async () => {
    const { id } = await newOrder(1000);
    for (const token of [undefined, "not-a-token"]) {
      assertError(await call("POST", "/orders", { token, body: { paid: 1000 } }), 401);
      assertError(await call("GET", `/orders/${id}`, { token }), 401);
      assertError(await call("POST", `/orders/${id}/refunds`, { token, body: { amount: 100, userId: 1 } }), 401);
    }
    await assertRefunds(id, []);
  });
});

describe("orders", () => {
  test("a created order can be read back by its owner, from any session", async () => {
    const order = await newOrder(2500);
    assert.ok(Number.isInteger(order.id));
    assert.deepEqual(order, { id: order.id, owner: 1, paid: 2500, refunds: [] });
    for (const token of [alice, alice2]) {
      assert.deepEqual(await getOrder(order.id, token), { status: 200, body: order });
    }
  });

  test("the owner comes from the session, not from the body", async () => {
    const res = await call("POST", "/orders", { token: bob, body: { paid: 500, owner: 1, userId: 1 } });
    assert.deepEqual([res.status, res.body.owner], [201, 2]);
  });

  test("another customer cannot read the order", async () => {
    const { id } = await newOrder(1000);
    const res = await getOrder(id, bob);
    assertError(res, 403);
    assert.equal(res.body.paid, undefined);
  });

  test("rejects a paid amount that is not a positive whole number", async () => {
    for (const paid of [0, -1, 10.5, "1000", null, true, [1000], undefined]) {
      assertError(await call("POST", "/orders", { token: alice, body: { paid } }), 400);
    }
  });

  test("orders created at the same time get their own ids", async () => {
    const orders = await Promise.all(
      Array.from({ length: 20 }, (_, i) => newOrder(100 + i, i % 2 ? alice : bob)),
    );
    assert.equal(new Set(orders.map(({ id }) => id)).size, 20);
    for (const [i, order] of orders.entries()) {
      assert.deepEqual((await getOrder(order.id, i % 2 ? alice : bob)).body, order);
    }
  });
});

describe("refunds", () => {
  test("partial refunds add up to the paid amount and no further", async () => {
    const { id } = await newOrder(1000);
    for (const [i, amount] of [300, 699, 1].entries()) {
      const res = await refund(id, { amount, userId: 1 });
      assert.deepEqual(res, { status: 201, body: { id: i + 1, amount } });
    }
    assertError(await refund(id, { amount: 1, userId: 1 }), 409);
    await assertRefunds(id, [300, 699, 1]);
  });

  test("a refund that is too large changes nothing, and a smaller one still works", async () => {
    const { id } = await newOrder(1000);
    for (const amount of [1001, Number.MAX_SAFE_INTEGER]) {
      assertError(await refund(id, { amount, userId: 1 }), 409);
    }
    await assertRefunds(id, []);
    assert.equal((await refund(id, { amount: 1000, userId: 1 })).status, 201);
    await assertRefunds(id, [1000]);
  });

  test("rejects an amount that is not a positive whole number", async () => {
    const { id } = await newOrder(1000);
    for (const amount of [0, -100, 0.5, "100", null, true, [100], undefined]) {
      assertError(await refund(id, { amount, userId: 1 }), 400);
    }
    await assertRefunds(id, []);
  });

  test("another customer cannot refund the order, whatever userId they send", async () => {
    const { id } = await newOrder(1000);
    for (const userId of [1, 2, "1", undefined]) {
      assertError(await refund(id, { amount: 100, userId }, bob), 403);
    }
    await assertRefunds(id, []);
  });

  test("the userId field does not lock the owner out or raise the limit", async () => {
    const { id } = await newOrder(300);
    for (const userId of [2, undefined, 999]) {
      assert.equal((await refund(id, { amount: 100, userId })).status, 201);
    }
    for (const userId of [1, 2, undefined, 999]) {
      assertError(await refund(id, { amount: 100, userId }), 409);
    }
    await assertRefunds(id, [100, 100, 100]);
  });

  test("refunds on one order leave other orders alone", async () => {
    const [first, second] = [await newOrder(1000), await newOrder(1000)];
    assert.equal((await refund(first.id, { amount: 1000, userId: 1 })).status, 201);
    await assertRefunds(second.id, []);
    assert.equal((await refund(second.id, { amount: 1000, userId: 1 })).status, 201);
  });
});

// A refund waits for the payment provider, so requests overlap inside the app.
// Whatever the order they land in, an order never pays out more than was paid.
describe("refunds at the same time", () => {
  // Sends the requests together (or gapMs apart), on a new order each round.
  // Exactly `wins` must succeed, and the stored refunds must match the replies.
  async function race({ paid, requests, wins, gapMs = () => 0 }) {
    for (let round = 0; round < ROUNDS; round++) {
      const { id } = await newOrder(paid);
      const replies = await Promise.all(requests.map(async ({ token, ...body }, i) => {
        const wait = i * gapMs(round);
        if (wait) await sleep(wait);
        return refund(id, body, token);
      }));
      const accepted = replies.filter(({ status }) => status === 201).map(({ body }) => body);
      for (const res of replies) if (res.status !== 201) assertError(res, 409);

      const { refunds } = (await getOrder(id)).body;
      const context = `round ${round}: paid ${paid}, refunds ${JSON.stringify(refunds)}`;
      assert.ok(sum(refunds) <= paid, `paid out too much, ${context}`);
      assert.equal(accepted.length, wins, context);
      const byId = (a, b) => a.id - b.id;
      assert.deepEqual(accepted.sort(byId), refunds.toSorted(byId), context);
      assert.equal(new Set(refunds.map((entry) => entry.id)).size, refunds.length, `repeated id, ${context}`);
    }
  }
  const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

  test("only one of several full refunds succeeds", () =>
    race({ paid: 1000, wins: 1, requests: times(8, () => ({ amount: 1000, userId: 1 })) }));

  test("only one succeeds when the requests arrive a few milliseconds apart", () =>
    race({
      paid: 1000, wins: 1, gapMs: (round) => 1 + (round % 5),
      requests: times(5, () => ({ amount: 1000, userId: 1 })),
    }));

  test("only one succeeds when each request sends a different userId", () =>
    race({
      paid: 1000, wins: 1,
      requests: [1, 2, 3, "1", null, undefined].map((userId) => ({ amount: 1000, userId })),
    }));

  test("only one succeeds across two sessions of the same customer", () =>
    race({
      paid: 1000, wins: 1,
      requests: times(6, (i) => ({ amount: 1000, userId: 1, token: i % 2 ? alice : alice2 })),
    }));

  test("only one succeeds when the amounts differ but no two fit together", () =>
    race({ paid: 1000, wins: 1, requests: times(6, (i) => ({ amount: 600 + i, userId: 1 })) }));

  test("partial refunds stop exactly at the paid amount", () =>
    race({ paid: 1000, wins: 4, requests: times(10, () => ({ amount: 250, userId: 1 })) }));

  test("refunds that all fit are all accepted", () =>
    race({ paid: 1000, wins: 5, requests: times(5, () => ({ amount: 200, userId: 1 })) }));

  test("full refunds on different orders do not block each other", async () => {
    const orders = await Promise.all(times(8, () => newOrder(1000)));
    const replies = await Promise.all(orders.map(({ id }) => refund(id, { amount: 1000, userId: 1 })));
    assert.deepEqual(replies.map(({ status }) => status), times(8, () => 201));
    for (const { id } of orders) await assertRefunds(id, [1000]);
  });
});

describe("bad requests", () => {
  test("malformed JSON gets a 400 and has no effect", async () => {
    const { id } = await newOrder(1000);
    for (const path of ["/login", "/orders", `/orders/${id}/refunds`]) {
      assertError(await call("POST", path, { token: alice, raw: '{"amount": 100' }), 400);
    }
    await assertRefunds(id, []);
  });

  test("unknown orders, paths and methods get a 404", async () => {
    const { id } = await newOrder(1000);
    for (const [method, path] of [
      ["GET", "/orders/999999999"],
      ["POST", "/orders/999999999/refunds"],
      ["GET", "/orders/abc"],
      ["GET", "/nope"],
      ["GET", `/orders/${id}/refunds`],
      ["POST", `/orders/${id}`],
      ["DELETE", `/orders/${id}`],
    ]) {
      const body = method === "POST" ? { amount: 100, userId: 1 } : undefined;
      assertError(await call(method, path, { token: alice, body }), 404);
    }
    await assertRefunds(id, []);
  });
});
