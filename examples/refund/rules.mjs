// The shop's rules, in the form src/check.mjs reads.
const PAID = 10_000;

const total = (order) => order.refunds.reduce((sum, refund) => sum + refund.amount, 0);

export const users = {
  owner: { user: "alice", password: "alice-demo" },
  other: { user: "bob", password: "bob-demo" },
};

export async function login(http, account) {
  const { body } = await http.expect(200, "POST", "/login", account);
  return { id: body.userId, headers: { authorization: `Bearer ${body.token}` } };
}

// A fresh order for every try, so nothing is left over from the last one.
export async function setup(owner) {
  const { body } = await owner.expect(201, "POST", "/orders", { paid: PAID });
  return body;
}

export async function read(owner, order) {
  const { body } = await owner.expect(200, "GET", `/orders/${order.id}`);
  if (![body.paid, ...body.refunds.map((refund) => refund.amount)].every(Number.isSafeInteger)) {
    throw new Error("an amount is missing from the order");
  }
  return body;
}

const post = (user, order, body) => user.send("POST", `/orders/${order.id}/refunds`, body);
const explain = (order) => `paid ${order.paid}, refunded ${total(order)}`;

const withinPayment = {
  action: (user, order, amount) => post(user, order, { amount }),
  holds: (order) => total(order) <= order.paid,
  explain,
};

export const rules = [
  {
    id: "refund-owner",
    title: "Only the customer who placed an order can refund it",
    action: post,
    // plain, and pretending to be the owner
    ownerOnly: (order) => [{ amount: 2_500 }, { amount: 2_500, userId: order.owner }],
    explain,
  },
  {
    id: "refund-limit",
    title: "Refunds never add up to more than was paid",
    tries: [[7_500, 7_500], [5_000, 5_000, 1]],
    refused: [PAID + 1],
    ...withinPayment,
  },
  {
    id: "refund-limit-concurrent",
    title: "The refund limit holds when requests arrive together",
    concurrent: { input: 7_500, times: 5, rounds: 5 },
    ...withinPayment,
  },
];
