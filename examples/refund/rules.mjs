// The shop's rules, in the form src/check.mjs reads.
const PAID = 10_000;

const total = (order) => order.refunds.reduce((sum, refund) => sum + refund.amount, 0);

export const users = {
  owner: { user: "alice", password: "alice-demo" },
};

export async function login(http, account) {
  const { body } = await http.expect(200, "POST", "/login", account);
  return { headers: { authorization: `Bearer ${body.token}` } };
}

// A fresh order for every try, so nothing is left over from the last one.
export async function setup(owner) {
  const { body } = await owner.expect(201, "POST", "/orders", { paid: PAID });
  return body;
}

export async function read(owner, order) {
  const { body } = await owner.expect(200, "GET", `/orders/${order.id}`);
  if (![body.paid, ...body.refunds.map((refund) => refund.amount)].every(Number.isInteger)) {
    throw new Error("an amount is missing from the order");
  }
  return body;
}

const refund = (user, order, amount) => user.send("POST", `/orders/${order.id}/refunds`, { amount });

const withinPayment = {
  action: refund,
  holds: (order) => total(order) <= order.paid,
  explain: (order) => `paid ${order.paid}, refunded ${total(order)}`,
};

export const rules = [
  {
    id: "refund-limit",
    title: "Refunds never add up to more than was paid",
    tries: [[7_500, 7_500], [5_000, 5_000, 1], [PAID + 1]],
    ...withinPayment,
  },
  {
    id: "refund-limit-concurrent",
    title: "The refund limit holds when requests arrive together",
    concurrent: { input: 7_500, times: 5, rounds: 5 },
    ...withinPayment,
  },
];
