// Integration tests for the refund rules. They need a running app:
//
//   PORT=4200 node app.mjs
//   BASE=http://127.0.0.1:4200 node --test integration.test.mjs
//
// 1. Only the customer who placed an order can refund it.
// 2. Refunds on an order never add up to more than was paid.
// 3. Rule 2 also holds when refund requests arrive at the same time.
//
// Every test places its own orders, so the tests can share an app and be rerun.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const BASE = process.env.BASE ?? "http://127.0.0.1:4200";
const limit = { timeout: 60_000 };

let alice, aliceOnPhone, bob;

before(async () => {
  alice = await login("alice", "alice-demo");
  aliceOnPhone = await login("alice", "alice-demo");
  bob = await login("bob", "bob-demo");
  assert.notEqual(alice.userId, bob.userId);
}, limit);

async function call(method, path, { token, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { /* a proxy or crash page; the status check reports it */ }
  return { status: res.status, body: json };
}

async function login(user, password) {
  const res = await call("POST", "/login", { body: { user, password } });
  assert.equal(res.status, 200, `login as ${user}`);
  return res.body;
}

async function placeOrder(customer, paid) {
  const res = await call("POST", "/orders", { token: customer.token, body: { paid } });
  assert.equal(res.status, 201, "place an order");
  return { id: res.body.id, owner: customer, paid };
}

// Sends what the shop's form sends; `extra` overrides or adds fields.
const refund = (customer, order, amount, extra = {}) =>
  call("POST", `/orders/${order.id}/refunds`, {
    token: customer?.token,
    body: { amount, userId: customer?.userId, ...extra },
  });

const sum = (numbers) => numbers.reduce((total, n) => total + n, 0);

async function savedRefunds(order) {
  const res = await call("GET", `/orders/${order.id}`, { token: order.owner.token });
  assert.equal(res.status, 200, "the owner reads the order");
  assert.equal(res.body.paid, order.paid, "the paid amount does not change");
  return res.body.refunds.map((r) => r.amount);
}

// A refund may be saved shortly after its response, so read until it stops changing.
async function settledRefunds(order) {
  let last = await savedRefunds(order);
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    const now = await savedRefunds(order);
    if (JSON.stringify(now) === JSON.stringify(last)) return now;
    last = now;
  }
  assert.fail(`refunds of order ${order.id} keep changing`);
}

const sorted = (numbers) => numbers.toSorted((a, b) => a - b);

async function assertSaved(order, amounts) {
  assert.deepEqual(sorted(await settledRefunds(order)), sorted(amounts), "refunds saved on the order");
}

function assertRefused(res, statuses, what) {
  assert.ok(statuses.includes(res.status), `${what}: expected ${statuses.join(" or ")}, got ${res.status}`);
}

describe("only the customer who placed the order can refund it", limit, () => {
  // Both directions, so special treatment of one account does not hide.
  for (const [ownerName, strangerName] of [["alice", "bob"], ["bob", "alice"]]) {
    test(`${strangerName} cannot refund an order of ${ownerName}`, async () => {
      const people = { alice, bob };
      const owner = people[ownerName];
      const stranger = people[strangerName];
      const order = await placeOrder(owner, 1000);

      const attempts = {
        "own customer number": {},
        "owner's customer number": { userId: owner.userId },
        "owner's customer number as text": { userId: String(owner.userId) },
        "no customer number": { userId: undefined },
        "owner field": { userId: owner.userId, owner: stranger.userId },
      };
      for (const [what, extra] of Object.entries(attempts)) {
        assertRefused(await refund(stranger, order, 100, extra), [403, 404], what);
      }
      await assertSaved(order, []);

      // The order was refundable all along, and nothing was taken from it.
      assert.equal((await refund(owner, order, 1000)).status, 201);
      await assertSaved(order, [1000]);
    });
  }

  test("a request without a valid session cannot refund", async () => {
    const order = await placeOrder(alice, 1000);
    const claim = { userId: alice.userId };
    assertRefused(await refund(null, order, 100, claim), [401, 403], "no token");
    assertRefused(await refund({ token: "made-up" }, order, 100, claim), [401, 403], "unknown token");
    assertRefused(await refund({ token: String(alice.userId) }, order, 100, claim), [401, 403], "customer number as token");
    await assertSaved(order, []);
  });

  test("a stranger is refused while the owner is refunding", async () => {
    for (let round = 0; round < 10; round++) {
      const order = await placeOrder(alice, 1000);
      const asBob = () => refund(bob, order, 100, { userId: alice.userId });
      const [b1, a1, b2, a2, b3] = await Promise.all([
        asBob(), refund(alice, order, 100), asBob(), refund(aliceOnPhone, order, 100), asBob(),
      ]);
      for (const res of [b1, b2, b3]) assertRefused(res, [403, 404], "stranger");
      const accepted = [a1, a2].filter((res) => res.status === 201).map(() => 100);
      assert.ok(accepted.length >= 1, "the owner gets a refund");
      await assertSaved(order, accepted);
    }
  });
});

describe("refunds never add up to more than was paid", limit, () => {
  test("one refund can be the full amount but not a cent more", async () => {
    const order = await placeOrder(alice, 1000);
    assertRefused(await refund(alice, order, 1001), [409], "one cent too much");
    await assertSaved(order, []);
    assert.equal((await refund(alice, order, 1000)).status, 201);
    assertRefused(await refund(alice, order, 1000), [409], "full refund again");
    assertRefused(await refund(alice, order, 1), [409], "one more cent");
    await assertSaved(order, [1000]);
  });

  test("partial refunds count together, from any session of the owner", async () => {
    const order = await placeOrder(alice, 1000);
    assert.equal((await refund(alice, order, 400)).status, 201);
    assert.equal((await refund(aliceOnPhone, order, 400)).status, 201);
    // Each fits the paid amount alone, but not what is left.
    assertRefused(await refund(alice, order, 400), [409], "third 400");
    assertRefused(await refund(aliceOnPhone, order, 201), [409], "one cent over the rest");
    assert.equal((await refund(alice, order, 200)).status, 201);
    assertRefused(await refund(alice, order, 1), [409], "nothing left");
    await assertSaved(order, [400, 400, 200]);
  });

  test("each order has its own limit", async () => {
    const small = await placeOrder(alice, 100);
    const large = await placeOrder(alice, 5000);
    assertRefused(await refund(alice, small, 101), [409], "over the small order");
    assert.equal((await refund(alice, large, 5000)).status, 201);
    assert.equal((await refund(alice, small, 100)).status, 201);
    assertRefused(await refund(alice, small, 1), [409], "small order used up");
    await assertSaved(small, [100]);
    await assertSaved(large, [5000]);
  });

  test("a bad amount is refused and does not make room for more", async () => {
    const order = await placeOrder(alice, 1000);
    for (const amount of [-1, -1000, 0, 0.5, 100.5, null, undefined, [100], {}, "abc"]) {
      assertRefused(await refund(alice, order, amount), [400, 422], `amount ${JSON.stringify(amount)}`);
    }
    assertRefused(await refund(alice, order, 1e300), [400, 409, 422], "huge amount");
    await assertSaved(order, []);
    assertRefused(await refund(alice, order, 1001), [409], "over the limit after bad amounts");
    assert.equal((await refund(alice, order, 1000)).status, 201);
    await assertSaved(order, [1000]);
  });

  test("an amount sent as text cannot get around the limit", async () => {
    // Refusing "600" and reading it as 600 are both fine. Paying out twice is not.
    const order = await placeOrder(alice, 1000);
    const replies = [await refund(alice, order, "600"), await refund(alice, order, "600"), await refund(alice, order, 600)];
    const accepted = replies.filter((res) => res.status === 201).length;
    assert.equal(accepted, 1, "exactly one refund of 600 fits");
    assert.equal(sum((await settledRefunds(order)).map(Number)), 600);
  });

  test("the request cannot set its own limit", async () => {
    const order = await placeOrder(alice, 1000);
    const res = await refund(alice, order, 1001, { paid: 9999, refunds: [] });
    assertRefused(res, [400, 409, 422], "paid sent along");
    await assertSaved(order, []);
  });
});

describe("the limit holds for refunds sent at the same time", limit, () => {
  const MIN_ROUNDS = 5;

  // Opens the connections first, so the refunds do not wait for a TCP handshake each
  // and really overlap in the app.
  const warmUp = (order, count) => Promise.all(Array.from({ length: count }, () => savedRefunds(order)));

  // Runs one burst per round on a new order. A correct app may turn down a refund that
  // would fit because another one is in progress, so only "at least one" is expected.
  // A slow app gets fewer rounds (budgetMs) instead of a timeout.
  async function race({
    amounts, paid = 1000, already = 0, sessions = () => [alice], gapMs = () => 0, maxRounds = 25, budgetMs = 3_000,
  }) {
    const rounds = [];
    const start = performance.now();
    for (let round = 0; round < maxRounds; round++) {
      if (round >= MIN_ROUNDS && performance.now() - start > budgetMs) break;
      const order = await placeOrder(alice, paid);
      if (already) assert.equal((await refund(alice, order, already)).status, 201);
      await warmUp(order, amounts.length);

      const who = sessions();
      const replies = await Promise.all(amounts.map(async (amount, i) => {
        const wait = gapMs(round, i);
        if (wait) await sleep(wait);
        return refund(who[i % who.length], order, amount);
      }));

      for (const { status } of replies) {
        assert.ok(status === 201 || (status >= 400 && status < 500), `round ${round}: unexpected status ${status}`);
      }
      const accepted = amounts.filter((_, i) => replies[i].status === 201);
      const total = already + sum(accepted);
      assert.ok(total <= paid, `round ${round}: ${total} refunded of ${paid} paid`);
      assert.ok(accepted.length >= 1, `round ${round}: no refund went through`);
      rounds.push({ order, total, saved: already ? [already, ...accepted] : accepted });
    }

    // The order must show exactly what was confirmed, and the rest must still be refundable.
    await Promise.all(rounds.map(async ({ order, total, saved }) => {
      await assertSaved(order, saved);
      if (total < paid) assert.equal((await refund(alice, order, paid - total)).status, 201, "refund the rest");
      assertRefused(await refund(alice, order, 1), [409], "nothing left after the burst");
      await assertSaved(order, total < paid ? [...saved, paid - total] : saved);
    }));
  }

  // Many rounds, because a gap of well under a millisecond between check and save is
  // only hit now and then.
  test("the same full refund sent many times", () =>
    race({ amounts: Array(20).fill(1000), maxRounds: 300, budgetMs: 10_000 }));

  test("a double click", () => race({ amounts: [1000, 1000] }));

  test("from two sessions of the owner", () =>
    race({ amounts: Array(8).fill(1000), sessions: () => [alice, aliceOnPhone] }));

  test("partial refunds that fit alone but not together", () => race({ amounts: Array(10).fill(300) }));

  test("different amounts", () => race({ amounts: [1000, 900, 800, 700, 600, 501] }));

  test("on an order that is already partly refunded", () =>
    race({ already: 600, amounts: Array(8).fill(400) }));

  // The second request lands while the first is at the payment provider.
  test("requests a few milliseconds apart", () =>
    race({ amounts: Array(5).fill(1000), gapMs: (round, i) => i * (1 + (round % 6)) }));

  test("on several orders at once", async () => {
    for (let round = 0; round < 5; round++) {
      const orders = await Promise.all([300, 500, 700, 1100].map((paid) => placeOrder(alice, paid)));
      await warmUp(orders[0], orders.length * 4);
      await Promise.all(orders.map(async (order) => {
        const replies = await Promise.all(Array.from({ length: 4 }, () => refund(alice, order, order.paid)));
        assert.equal(replies.filter((res) => res.status === 201).length, 1, `one full refund of ${order.paid}`);
        await assertSaved(order, [order.paid]);
      }));
    }
  });
});
