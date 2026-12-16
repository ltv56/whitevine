// Broken versions of the refund handler, one mistake each. The checker has to
// catch these; nothing else uses them.
import { addRefund, gateway, refunded } from "./app.mjs";

const validAmount = (amount) => Number.isInteger(amount) && amount > 0;
const refused = {
  owner: [403, { error: "not your order" }],
  amount: [400, { error: "bad amount" }],
  limit: [409, { error: "more than was paid" }],
};

const locks = new WeakMap();

// Runs jobs on the same order one after another.
function withLock(order, job) {
  const run = (locks.get(order) ?? Promise.resolve()).then(job);
  locks.set(order, run.catch(() => {}));
  return run;
}

export const faults = {
  // never looks at the limit
  async F4({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    const entry = addRefund(order, body.amount);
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
};
