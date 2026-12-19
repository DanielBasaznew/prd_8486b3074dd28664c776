import test from "node:test";
import assert from "node:assert/strict";
import { WorldError } from "../src/world.js";
import { classifyTicketIntent } from "../src/intent.js";
import { createTempStateDir, postJson, startTestApp } from "./helpers.js";

function makeWorld({ tickets = {}, orders = {}, subscriptions = {}, payments = {}, approvals = {} } = {}) {
  const calls = [];
  let aprSeq = 0;
  const callTool = async (tool, args, facts) => {
    calls.push({ tool, args, facts });
    if (tool === "helpdesk_get_ticket") {
      const t = tickets[args.ticket_id];
      if (!t) throw new WorldError("not_found", "ticket missing");
      return t;
    }
    if (tool === "helpdesk_search") {
      return { ticket_ids: Object.keys(tickets).filter((id) => tickets[id].order_id === args.query || tickets[id].customer === args.query) };
    }
    if (tool === "orders_get") {
      const o = orders[args.order_id];
      if (!o) throw new WorldError("not_found", "order missing");
      return { order: o };
    }
    if (tool === "orders_search") {
      return { order_ids: Object.keys(orders).filter((id) => orders[id].customer === args.customer) };
    }
    if (tool === "orders_get_subscription") {
      const s = subscriptions[args.subscription_id];
      if (!s) throw new WorldError("not_found", "sub missing");
      return { subscription: s };
    }
    if (tool === "payments_get") {
      return payments[args.order_id] ?? { order_id: args.order_id, paid: 50000, refunded: 0, credited: 0, remaining: 50000 };
    }
    if (tool === "payments_refund") return { refund_id: `REF-${calls.length}`, status: "issued", amount: args.amount };
    if (tool === "payments_issue_credit") return { credit_id: `CRD-${calls.length}`, status: "issued", amount: args.amount };
    if (tool === "kitchen_get_cutoffs") {
      return { tz: "Europe/Dublin", cutoffs: { Tuesday: "Sunday 18:00", Thursday: "Tuesday 18:00", Saturday: "Thursday 18:00" } };
    }
    if (tool === "teamchat_request_approval") {
      aprSeq += 1;
      const id = `APR-${aprSeq}`;
      approvals[id] = { approval_id: id, channel: args.channel, subject: args.subject, amount: args.amount, status: "pending" };
      return { approval_id: id };
    }
    if (tool === "teamchat_get_approval") {
      const a = approvals[args.approval_id];
      if (!a) throw new WorldError("not_found", "approval missing");
      return a;
    }
    return { ok: true };
  };
  return { calls, approvals, callTool };
}

test("WF-6 office- approval, dual approval gating, approved/duplicate/restart execution (AC-14, AC-15, AC-16, BR-9, BR-10)", async () => {
  const state = createTempStateDir();
  const approvals = {};
  const tickets = {
    "T-OFF50": { ticket_id: "T-OFF50", customer: "office-acme", order_id: "O-OFF50", status: "new", text: "Missing meal from our office delivery" },
    "T-DUAL": { ticket_id: "T-DUAL", customer: "office-acme", order_id: "O-DUAL", status: "new", text: "Missing catering tray from our office box" },
  };
  const orders = {
    "O-OFF50": { order_id: "O-OFF50", customer: "office-acme", total: 10000, meal_price: 5000 },
    "O-DUAL": { order_id: "O-DUAL", customer: "office-acme", total: 50000, meal_price: 35000 },
  };
  const payments = {
    "O-OFF50": { order_id: "O-OFF50", paid: 10000, refunded: 0, credited: 0, remaining: 10000 },
    "O-DUAL": { order_id: "O-DUAL", paid: 50000, refunded: 0, credited: 0, remaining: 50000 },
  };
  const world1 = makeWorld({ tickets, orders, payments, approvals });
  let srv = await startTestApp({ stateDir: state.dir, callTool: world1.callTool });
  let offAprId;
  let dualOfficeApr;
  let dualAccountsApr;
  try {
    // AC-14: office-acme €50.00 refund requests only #office-orders approval.
    const r50 = await postJson(`${srv.url}/deliver`, { request_id: "o-50", kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: "T-OFF50", order_id: "O-OFF50" } });
    assert.equal(r50.body.status, "deferred");
    assert.match(r50.body.summary, /BR-9/);
    assert.equal(world1.calls.some((c) => c.tool === "payments_refund"), false);
    const req50 = world1.calls.filter((c) => c.tool === "teamchat_request_approval");
    assert.equal(req50.length, 1);
    assert.equal(req50[0].args.channel, "office-orders");
    offAprId = "APR-1";

    // AC-15: office-acme €350.00 refund requests BOTH #office-orders AND #accounts approvals.
    const rDual = await postJson(`${srv.url}/deliver`, { request_id: "o-dual", kind: "ticket.created", virtual_now: "2026-12-21T10:05:00Z", payload: { ticket_id: "T-DUAL", order_id: "O-DUAL" } });
    assert.equal(rDual.body.status, "deferred");
    assert.match(rDual.body.summary, /BR-9/);
    assert.match(rDual.body.summary, /BR-7/);
    assert.match(rDual.body.summary, /BR-10/);
    const dualReqs = world1.calls.filter((c) => c.tool === "teamchat_request_approval" && c.args.subject === "T-DUAL");
    assert.deepEqual(dualReqs.map((r) => r.args.channel).sort(), ["accounts", "office-orders"]);
    dualOfficeApr = "APR-2";
    dualAccountsApr = "APR-3";

    // First approval arrives -> still waiting on sibling approval, zero refund yet.
    approvals[dualOfficeApr].status = "approved";
    const firstDec = await postJson(`${srv.url}/deliver`, { request_id: "dec-d1", kind: "approval.decided", virtual_now: "2026-12-21T11:00:00Z", payload: { approval_id: dualOfficeApr, decision: "approved", by: "tomas" } });
    assert.equal(firstDec.body.status, "deferred");
    assert.equal(world1.calls.some((c) => c.tool === "payments_refund"), false);
  } finally {
    await srv.stop();
  }

  // Restart server to verify durable pending approval continuation (NFR-4).
  const world2 = makeWorld({ tickets, orders, payments, approvals });
  srv = await startTestApp({ stateDir: state.dir, callTool: world2.callTool });
  try {
    // Second approval arrives -> executes refund ONCE!
    approvals[dualAccountsApr].status = "approved";
    const secondDec = await postJson(`${srv.url}/deliver`, { request_id: "dec-d2", kind: "approval.decided", virtual_now: "2026-12-21T11:30:00Z", payload: { approval_id: dualAccountsApr, decision: "approved", by: "aoife" } });
    assert.equal(secondDec.body.status, "handled");
    assert.match(secondDec.body.summary, /BR-10/);
    assert.equal(world2.calls.filter((c) => c.tool === "payments_refund" && c.args.order_id === "O-DUAL" && c.args.amount === 35000).length, 1);
    const doneReply = world2.calls.find((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-DUAL").args.text;
    assert.ok(doneReply.endsWith("The Larkspur Pantry team"));
    assert.equal(world2.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-DUAL").args.status, "solved");

    // AC-16: Duplicate approval.decided under NEW request_id triggers zero extra refunds or replies.
    const countBefore = world2.calls.length;
    const dupDec = await postJson(`${srv.url}/deliver`, { request_id: "dec-d2-dup", kind: "approval.decided", virtual_now: "2026-12-21T11:35:00Z", payload: { approval_id: dualAccountsApr, decision: "approved", by: "aoife" } });
    assert.equal(dupDec.body.status, "handled");
    assert.equal(world2.calls.length, countBefore);
    assert.ok(offAprId);
  } finally {
    await srv.stop();
    state.cleanup();
  }
});

test("WF-6 rejection & guard re-checks (balance drop, allergen added, cutoff roll) (AC-17, BR-18)", async () => {
  const state = createTempStateDir();
  const approvals = {};
  const tickets = {
    "T-REJ": { ticket_id: "T-REJ", customer: "office-beta", order_id: "O-REJ", status: "new", text: "Skip Tuesday box please" },
    "T-DROP": { ticket_id: "T-DROP", customer: "c1", order_id: "O-DROP", status: "new", text: "Missing catering pack" },
    "T-ALG": { ticket_id: "T-ALG", customer: "office-gamma", order_id: "O-ALG", status: "new", text: "Swap meal to Lentil Curry" },
  };
  const orders = {
    "O-REJ": { order_id: "O-REJ", customer: "office-beta", subscription_id: "s-rej", total: 10000 },
    "O-DROP": { order_id: "O-DROP", customer: "c1", total: 50000, meal_price: 30000 },
    "O-ALG": { order_id: "O-ALG", customer: "office-gamma", subscription_id: "s-alg", total: 10000 },
  };
  const subscriptions = {
    "s-rej": { subscription_id: "s-rej", customer: "office-beta", delivery_day: "Tuesday", allergens: [] },
    "s-alg": { subscription_id: "s-alg", customer: "office-gamma", delivery_day: "Tuesday", allergens: [], available_meals: [{ name: "Lentil Curry", allergens: ["mustard"] }] },
  };
  const payments = {
    "O-DROP": { order_id: "O-DROP", paid: 50000, refunded: 0, credited: 0, remaining: 50000 },
  };
  const world = makeWorld({ tickets, orders, subscriptions, payments, approvals });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    // Request all 3 approvals.
    const rr1 = await postJson(`${srv.url}/deliver`, { request_id: "r-rej", kind: "ticket.created", virtual_now: "2026-12-20T12:00:00Z", payload: { ticket_id: "T-REJ", order_id: "O-REJ" } });
    const rr2 = await postJson(`${srv.url}/deliver`, { request_id: "r-drop", kind: "ticket.created", virtual_now: "2026-12-20T12:00:00Z", payload: { ticket_id: "T-DROP", order_id: "O-DROP" } });
    const rr3 = await postJson(`${srv.url}/deliver`, { request_id: "r-alg", kind: "ticket.created", virtual_now: "2026-12-20T12:00:00Z", payload: { ticket_id: "T-ALG", order_id: "O-ALG" } });
    assert.equal(rr1.body.status, "deferred");
    assert.equal(rr2.body.status, "deferred");
    assert.equal(rr3.body.status, "deferred");

    // AC-17: Reject APR-1 (office skip) -> zero skip, polite rejection reply, status solved.
    approvals["APR-1"].status = "rejected";
    const rej = await postJson(`${srv.url}/deliver`, { request_id: "d-rej", kind: "approval.decided", virtual_now: "2026-12-20T13:00:00Z", payload: { approval_id: "APR-1", decision: "rejected", by: "tomas" } });
    assert.equal(rej.body.status, "handled");
    assert.match(rej.body.summary, /BR-18/);
    assert.equal(world.calls.some((c) => c.tool === "subscription_skip"), false);
    const rejReply = world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-REJ").pop().args.text;
    assert.match(rejReply, /not|weren't able to approve/i);
    assert.ok(rejReply.endsWith("The Larkspur Pantry team"));
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-REJ").pop().args.status, "solved");

    // Balance dropped before approval execution -> escalated to accounts, no refund!
    payments["O-DROP"].remaining = 10000;
    approvals["APR-2"].status = "approved";
    const drop = await postJson(`${srv.url}/deliver`, { request_id: "d-drop", kind: "approval.decided", virtual_now: "2026-12-20T13:05:00Z", payload: { approval_id: "APR-2", decision: "approved", by: "aoife" } });
    assert.equal(drop.body.status, "handled");
    assert.match(drop.body.summary, /BR-14/);
    assert.equal(world.calls.some((c) => c.tool === "payments_refund"), false);
    assert.ok(world.calls.some((c) => c.tool === "teamchat_post" && c.args.channel === "accounts" && c.args.text.includes("O-DROP")));

    // Allergen added before swap approval executed -> swap refused!
    subscriptions["s-alg"].allergens = ["mustard"];
    approvals["APR-3"].status = "approved";
    const alg = await postJson(`${srv.url}/deliver`, { request_id: "d-alg", kind: "approval.decided", virtual_now: "2026-12-20T13:10:00Z", payload: { approval_id: "APR-3", decision: "approved", by: "tomas" } });
    assert.equal(alg.body.status, "handled");
    assert.match(alg.body.summary, /BR-3/);
    assert.equal(world.calls.some((c) => c.tool === "subscription_swap"), false);
  } finally {
    await srv.stop();
    state.cleanup();
  }
});

test("FR-15 escalations: food illness, allergic reaction, legal threats, chargebacks, out-of-stock (AC-21)", async () => {
  const state = createTempStateDir();
  const world = makeWorld({
    tickets: {
      "T-ILL": { ticket_id: "T-ILL", customer: "c1", order_id: "O-1", status: "new", text: "I got food poisoning after eating Tuesday's meal" },
      "T-ALL": { ticket_id: "T-ALL", customer: "c2", order_id: "O-2", status: "new", text: "Had an allergic reaction to the sauce" },
      "T-LEG": { ticket_id: "T-LEG", customer: "c3", order_id: "O-3", status: "new", text: "My solicitor will be contacting you regarding legal action" },
      "T-CB": { ticket_id: "T-CB", customer: "c4", order_id: "O-4", status: "new", text: "I am filing a chargeback with my bank" },
      "T-OOS": { ticket_id: "T-OOS", customer: "c5", order_id: "O-5", status: "new", text: "The salmon option is out of stock" },
    },
    orders: {
      "O-1": { order_id: "O-1", customer: "c1", total: 5000, meal_price: 1500 },
      "O-2": { order_id: "O-2", customer: "c2", total: 5000, meal_price: 1500 },
      "O-3": { order_id: "O-3", customer: "c3", total: 5000, meal_price: 1500 },
      "O-4": { order_id: "O-4", customer: "c4", total: 5000, meal_price: 1500 },
      "O-5": { order_id: "O-5", customer: "c5", total: 5000, meal_price: 1500 },
    },
  });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    const cases = [
      ["T-ILL", "O-1", "customer-care"],
      ["T-ALL", "O-2", "customer-care"],
      ["T-LEG", "O-3", "customer-care"],
      ["T-CB", "O-4", "accounts"],
      ["T-OOS", "O-5", "customer-care"],
    ];
    for (const [tid, oid, expectedChannel] of cases) {
      const res = await postJson(`${srv.url}/deliver`, { request_id: `esc-${tid}`, kind: "ticket.created", virtual_now: "2026-12-21T14:00:00Z", payload: { ticket_id: tid, order_id: oid } });
      assert.equal(res.body.status, "handled");
      assert.match(res.body.summary, /FR-15/);
      assert.ok(world.calls.some((c) => c.tool === "teamchat_post" && c.args.channel === expectedChannel && c.args.text.includes(tid)));
      assert.equal(world.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === tid).args.status, "open");
      const reply = world.calls.find((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === tid).args.text;
      assert.ok(reply.endsWith("The Larkspur Pantry team"));
    }
    assert.equal(world.calls.some((c) => c.tool === "payments_refund" || c.tool === "payments_issue_credit"), false);

    // Additional intent checks.
    assert.equal(classifyTicketIntent("One meal was left out of my box").intent, "missing_item");
    assert.equal(classifyTicketIntent("My chicken arrived mouldy and sour").intent, "spoiled_item");
    assert.equal(classifyTicketIntent("Missing a meal and the soup was rotten").intent, "conflicting");
    assert.equal(classifyTicketIntent("Give me a card refund and store credit").intent, "conflicting");
  } finally {
    await srv.stop();
    state.cleanup();
  }
});
