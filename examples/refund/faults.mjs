// Broken versions of the refund handler, one mistake each. The checker has to
// catch these; nothing else uses them.
import { addRefund, gateway, refunded } from "./app.mjs";

const validAmount = (amount) => Number.isInteger(amount) && amount > 0;
const refused = {
  owner: [403, { error: "not your order" }],
  amount: [400, { error: "bad amount" }],
  limit: [409, { error: "more than was paid" }],
};

const cachedTotals = new WeakMap();
const locks = new WeakMap();

// Runs jobs on the same order one after another.
function withLock(order, job) {
  const run = (locks.get(order) ?? Promise.resolve()).then(job);
  locks.set(order, run.catch(() => {}));
  return run;
}

export const faults = {
  // never asks whose order it is
  async F1({ order, body }) {
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid) return refused.limit;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },

  // says no to a stranger, after the refund was saved
  async F2({ order, userId, body }) {
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid) return refused.limit;
    const entry = addRefund(order, body.amount);
    await gateway();
    return order.owner === userId ? [201, entry] : refused.owner;
  },

  // believes the userId in the request over the session
  async F3({ order, userId, body }) {
    if (order.owner !== (body.userId ?? userId)) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid) return refused.limit;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },

  // never looks at the limit
  async F4({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },

  // compares each refund with the payment, not their sum
  async F5({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if (body.amount > order.paid) return refused.limit;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },

  // lets the total go one cent over
  async F6({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid + 1) return refused.limit;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },

  // checks against a cached total that is refreshed a little later
  async F7({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if ((cachedTotals.get(order) ?? 0) + body.amount > order.paid) return refused.limit;
    const entry = addRefund(order, body.amount);
    setTimeout(() => cachedTotals.set(order, refunded(order)), 100);
    await gateway();
    return [201, entry];
  },

  // checks, waits for the gateway, then writes
  async F8({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid) return refused.limit;
    await gateway();
    return [201, addRefund(order, body.amount)];
  },

  // takes a lock, but read the total before it had the lock
  async F9({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    const before = refunded(order);
    return withLock(order, async () => {
      if (before + body.amount > order.paid) return refused.limit;
      await gateway();
      return [201, addRefund(order, body.amount)];
    });
  },

  // answers first and saves later, without checking again
  async F10({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    if (refunded(order) + body.amount > order.paid) return refused.limit;
    setTimeout(() => addRefund(order, body.amount), 200);
    return [201, { status: "queued" }];
  },
};
