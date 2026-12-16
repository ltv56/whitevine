// Broken versions of the refund handler, one mistake each. The checker has to
// catch these; nothing else uses them.
import { addRefund, gateway } from "./app.mjs";

const validAmount = (amount) => Number.isInteger(amount) && amount > 0;
const refused = {
  owner: [403, { error: "not your order" }],
  amount: [400, { error: "bad amount" }],
};

export const faults = {
  // never looks at the limit
  async F4({ order, userId, body }) {
    if (order.owner !== userId) return refused.owner;
    if (!validAmount(body.amount)) return refused.amount;
    const entry = addRefund(order, body.amount);
    await gateway();
    return [201, entry];
  },
};
