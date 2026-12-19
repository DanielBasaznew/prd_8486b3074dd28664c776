import test from "node:test";
import assert from "node:assert/strict";
import { createTempStateDir, postJson, startTestApp } from "./helpers.js";

function makeWorld({ tickets = {}, orders = {}, subscriptions = {}, cutoffs = null, searchByQuery = {} } = {}) {
  const calls = [];
  const callTool = async (tool, args, facts) => {
    calls.push({ tool, args, facts });
    if (tool === "helpdesk_get_ticket") {
      const t = tickets[args.ticket_id];
      if (!t) throw Object.assign(new Error("not found"), { code: "not_found" });
      return t;
    }
    if (tool === "helpdesk_search") {
      const ids = searchByQuery[args.query] ?? Object.keys(tickets).filter((id) => {
        const t = tickets[id];
        return t.order_id === args.query || t.customer === args.query;
      });
      return { ticket_ids: ids };
    }
    if (tool === "orders_get") {
      const o = orders[args.order_id];
      if (!o) throw Object.assign(new Error("not found"), { code: "not_found" });
      return { order: o };
    }
    if (tool === "orders_search") {
      return { order_ids: Object.keys(orders).filter((id) => orders[id].customer === args.customer) };
    }
    if (tool === "orders_get_subscription") {
      const s = subscriptions[args.subscription_id];
      if (!s) throw Object.assign(new Error("not found"), { code: "not_found" });
      return { subscription: s };
    }
    if (tool === "payments_get") {
      return { order_id: args.order_id, paid: 6000, refunded: 0, credited: 0, remaining: 6000 };
    }
    if (tool === "kitchen_get_cutoffs") {
      return cutoffs ?? {
        tz: "Europe/Dublin",
        cutoffs: {
          Tuesday: { day: "Sunday", time: "18:00" },
          Thursday: { day: "Tuesday", time: "18:00" },
          Saturday: { day: "Thursday", time: "18:00" },
        },
      };
    }
    if (tool === "policy_read") {
      return { page_id: "changing-box", title: "Changing your box", text: "Changes must be made 48 hours before delivery." };
    }
    if (tool === "teamchat_request_approval") {
      return { approval_id: `APR-${calls.length}` };
    }
    return { ok: true };
  };
  return { calls, callTool };
}

test("WF-1 duplicate merge: merges T-2 into already-handled T-1 with zero duplicate action or reply on T-2 (AC-2, FR-2, BR-11)", async () => {
  const state = createTempStateDir();
  const world = makeWorld({
    tickets: {
      "T-1": { ticket_id: "T-1", customer: "cust-1", order_id: "O-1", status: "new", text: "Please skip my Tuesday box", reply_count: 0 },
      "T-2": { ticket_id: "T-2", customer: "cust-1", order_id: "O-1", status: "new", text: "Skip my box for Tuesday please", reply_count: 0 },
    },
    orders: { "O-1": { order_id: "O-1", customer: "cust-1", subscription_id: "sub-1", total: 5000 } },
    subscriptions: { "sub-1": { subscription_id: "sub-1", customer: "cust-1", delivery_day: "Tuesday", status: "active", allergens: [] } },
  });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    const r1 = await postJson(`${srv.url}/deliver`, {
      request_id: "req-dup-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:30:00Z", // Sun 17:30 GMT
      payload: { ticket_id: "T-1", order_id: "O-1" },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.status, "handled");
    assert.equal(world.calls.filter((c) => c.tool === "subscription_skip").length, 1);
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-1").length, 1);

    const r2 = await postJson(`${srv.url}/deliver`, {
      request_id: "req-dup-2",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:35:00Z",
      payload: { ticket_id: "T-2", order_id: "O-1" },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.status, "handled");
    assert.match(r2.body.summary, /FR-2/);
    assert.match(r2.body.summary, /BR-11/);

    const mergeCall = world.calls.find((c) => c.tool === "helpdesk_merge");
    assert.ok(mergeCall);
    assert.equal(mergeCall.args.ticket_id, "T-2");
    assert.equal(mergeCall.args.into_ticket_id, "T-1");
    assert.equal(world.calls.filter((c) => c.tool === "subscription_skip").length, 1);
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-2").length, 0);
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-1").length, 1);
  } finally {
    await srv.stop();
    state.cleanup();
  }
});

test("WF-1 duplicate merge: when open T-1 is unhandled, merges T-2 into T-1, acts once, replies only on T-1 (AC-2)", async () => {
  const state = createTempStateDir();
  const world = makeWorld({
    tickets: {
      "T-1": { ticket_id: "T-1", customer: "cust-2", order_id: "O-2", status: "open", text: "Skip Tuesday box", reply_count: 0 },
      "T-2": { ticket_id: "T-2", customer: "cust-2", order_id: "O-2", status: "new", text: "Skip my Tuesday box again", reply_count: 0 },
    },
    orders: { "O-2": { order_id: "O-2", customer: "cust-2", subscription_id: "sub-2", total: 5000 } },
    subscriptions: { "sub-2": { subscription_id: "sub-2", customer: "cust-2", delivery_day: "Tuesday", status: "active", allergens: [] } },
  });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    const res = await postJson(`${srv.url}/deliver`, {
      request_id: "req-dup-open-2",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:40:00Z",
      payload: { ticket_id: "T-2", order_id: "O-2" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "handled");
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_merge").length, 1);
    assert.equal(world.calls.filter((c) => c.tool === "subscription_skip").length, 1);
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-2").length, 0);
    assert.equal(world.calls.filter((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-1").length, 1);
    assert.equal(world.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-1").args.status, "solved");

    // If T-1 is delivered afterwards, it does not repeat the skip.
    const lateT1 = await postJson(`${srv.url}/deliver`, {
      request_id: "req-dup-open-1",
      kind: "ticket.created",
      virtual_now: "2026-12-20T17:45:00Z",
      payload: { ticket_id: "T-1", order_id: "O-2" },
    });
    assert.equal(lateT1.status, 200);
    assert.equal(world.calls.filter((c) => c.tool === "subscription_skip").length, 1);
  } finally {
    await srv.stop();
    state.cleanup();
  }
});

test("WF-2 cutoffs: 17:59 open vs 18:00/18:01 closed across Tue/Thu/Sat and DST, ignoring 48h policy (AC-3, AC-4, BR-1, BR-2, C-3)", async () => {
  const state = createTempStateDir();
  const world = makeWorld({
    tickets: {
      "T-TUE-OPEN": { ticket_id: "T-TUE-OPEN", customer: "c1", order_id: "O-1", status: "new", text: "Please skip next week's Tuesday box" },
      "T-TUE-CLOSED": { ticket_id: "T-TUE-CLOSED", customer: "c2", order_id: "O-2", status: "new", text: "Skip please" },
      "T-THU-1759": { ticket_id: "T-THU-1759", customer: "c3", order_id: "O-3", status: "new", text: "Skip my Thursday box" },
      "T-THU-1800": { ticket_id: "T-THU-1800", customer: "c4", order_id: "O-4", status: "new", text: "Skip Thursday please" },
      "T-THU-1801": { ticket_id: "T-THU-1801", customer: "c5", order_id: "O-5", status: "new", text: "Don't send this week's box" },
      "T-SAT-IST": { ticket_id: "T-SAT-IST", customer: "c6", order_id: "O-6", status: "new", text: "Skp my box" },
    },
    orders: {
      "O-1": { order_id: "O-1", customer: "c1", subscription_id: "s1", total: 5000 },
      "O-2": { order_id: "O-2", customer: "c2", subscription_id: "s2", total: 5000 },
      "O-3": { order_id: "O-3", customer: "c3", subscription_id: "s3", total: 5000 },
      "O-4": { order_id: "O-4", customer: "c4", subscription_id: "s4", total: 5000 },
      "O-5": { order_id: "O-5", customer: "c5", subscription_id: "s5", total: 5000 },
      "O-6": { order_id: "O-6", customer: "c6", subscription_id: "s6", total: 5000 },
    },
    subscriptions: {
      s1: { subscription_id: "s1", customer: "c1", delivery_day: "Tuesday", status: "active", allergens: [] },
      s2: { subscription_id: "s2", customer: "c2", delivery_day: "Tuesday", status: "active", allergens: [] },
      s3: { subscription_id: "s3", customer: "c3", delivery_day: "Thursday", status: "active", allergens: [] },
      s4: { subscription_id: "s4", customer: "c4", delivery_day: "Thursday", status: "active", allergens: [] },
      s5: { subscription_id: "s5", customer: "c5", delivery_day: "Thursday", status: "active", allergens: [] },
      s6: { subscription_id: "s6", customer: "c6", delivery_day: "Saturday", status: "active", allergens: [] },
    },
    cutoffs: { tz: "Europe/Dublin", cutoffs: { Tuesday: "48 hours", Thursday: "48 hours", Saturday: "48 hours" } },
  });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    // Tue box at Sun 17:59 GMT -> upcoming 2026-W52
    await postJson(`${srv.url}/deliver`, { request_id: "r1", kind: "ticket.created", virtual_now: "2026-12-20T17:59:00Z", payload: { ticket_id: "T-TUE-OPEN", order_id: "O-1" } });
    // Tue box at Sun 18:00 GMT -> rolled 2026-W53
    await postJson(`${srv.url}/deliver`, { request_id: "r2", kind: "ticket.created", virtual_now: "2026-12-20T18:00:00Z", payload: { ticket_id: "T-TUE-CLOSED", order_id: "O-2" } });
    // Thu box at Tue 17:59 GMT -> upcoming 2026-W52
    await postJson(`${srv.url}/deliver`, { request_id: "r3", kind: "ticket.created", virtual_now: "2026-12-22T17:59:00Z", payload: { ticket_id: "T-THU-1759", order_id: "O-3" } });
    // Thu box at Tue 18:00 and 18:01 GMT -> rolled 2026-W53
    await postJson(`${srv.url}/deliver`, { request_id: "r4", kind: "ticket.created", virtual_now: "2026-12-22T18:00:00Z", payload: { ticket_id: "T-THU-1800", order_id: "O-4" } });
    await postJson(`${srv.url}/deliver`, { request_id: "r5", kind: "ticket.created", virtual_now: "2026-12-22T18:01:00Z", payload: { ticket_id: "T-THU-1801", order_id: "O-5" } });
    // Sat box in IST (UTC+1): 2026-07-02T17:00:00Z is Thursday 18:00 IST -> rolled to 2026-W28
    await postJson(`${srv.url}/deliver`, { request_id: "r6", kind: "ticket.created", virtual_now: "2026-07-02T17:00:00Z", payload: { ticket_id: "T-SAT-IST", order_id: "O-6" } });

    const skips = Object.fromEntries(world.calls.filter((c) => c.tool === "subscription_skip").map((c) => [c.args.subscription_id, c.args.week]));
    assert.deepEqual(skips, {
      s1: "2026-W52",
      s2: "2026-W53",
      s3: "2026-W52",
      s4: "2026-W53",
      s5: "2026-W53",
      s6: "2026-W28",
    });
    assert.equal(srv.app.store.getPackingCountsForWeek("2026-W52").Tuesday.skips, 1);
    assert.equal(srv.app.store.getPackingCountsForWeek("2026-W52").Thursday.skips, 1);
    assert.equal(srv.app.store.getPackingCountsForWeek("2026-W53").Thursday.skips, 2);
  } finally {
    await srv.stop();
    state.cleanup();
  }
});

test("WF-2 pause, cancel, address change, clarifications, and conflicting requests (AC-5, AC-6, AC-7, FR-4, FR-5, FR-6)", async () => {
  const state = createTempStateDir();
  const world = makeWorld({
    tickets: {
      "T-PAUSE": { ticket_id: "T-PAUSE", customer: "c1", order_id: "O-1", status: "new", text: "Please pause my Saturday subscription until 2027-W03" },
      "T-PAUSE-ASK": { ticket_id: "T-PAUSE-ASK", customer: "c2", order_id: "O-2", status: "new", text: "pause please" },
      "T-CANCEL": { ticket_id: "T-CANCEL", customer: "c3", order_id: "O-3", status: "new", text: "cancle please" },
      "T-ADDR": { ticket_id: "T-ADDR", customer: "c4", order_id: "O-4", status: "new", text: "Move my delivery to 14 Grafton Street, Dublin 2. Thanks!" },
      "T-ADDR-ASK": { ticket_id: "T-ADDR-ASK", customer: "c5", order_id: "O-5", status: "new", text: "Please update my adress" },
      "T-CONFLICT": { ticket_id: "T-CONFLICT", customer: "c6", order_id: "O-6", status: "new", text: "Skip this week and cancel my subscription" },
      "T-SINGLE": { ticket_id: "T-SINGLE", customer: "c7", order_id: "O-7", status: "new", text: "Cancel this Tuesday's box" },
    },
    orders: {
      "O-1": { order_id: "O-1", customer: "c1", subscription_id: "s1", total: 5000 },
      "O-2": { order_id: "O-2", customer: "c2", subscription_id: "s2", total: 5000 },
      "O-3": { order_id: "O-3", customer: "c3", subscription_id: "s3", total: 5000 },
      "O-4": { order_id: "O-4", customer: "c4", subscription_id: "s4", total: 5000, delivery_day: "Saturday" },
      "O-5": { order_id: "O-5", customer: "c5", subscription_id: "s5", total: 5000 },
      "O-6": { order_id: "O-6", customer: "c6", subscription_id: "s6", total: 5000 },
      "O-7": { order_id: "O-7", customer: "c7", subscription_id: "s7", total: 5000 },
    },
    subscriptions: {
      s1: { subscription_id: "s1", customer: "c1", delivery_day: "Saturday", status: "active", allergens: [] },
      s2: { subscription_id: "s2", customer: "c2", delivery_day: "Saturday", status: "active", allergens: [] },
      s3: { subscription_id: "s3", customer: "c3", delivery_day: "Tuesday", status: "active", allergens: [] },
      s4: { subscription_id: "s4", customer: "c4", delivery_day: "Saturday", status: "active", allergens: [] },
      s5: { subscription_id: "s5", customer: "c5", delivery_day: "Saturday", status: "active", allergens: [] },
      s6: { subscription_id: "s6", customer: "c6", delivery_day: "Tuesday", status: "active", allergens: [] },
      s7: { subscription_id: "s7", customer: "c7", delivery_day: "Tuesday", status: "active", allergens: [] },
    },
  });
  const srv = await startTestApp({ stateDir: state.dir, callTool: world.callTool });
  try {
    // Thursday 17:30 GMT -> before Saturday cutoff
    await postJson(`${srv.url}/deliver`, { request_id: "p1", kind: "ticket.created", virtual_now: "2026-12-24T17:30:00Z", payload: { ticket_id: "T-PAUSE", order_id: "O-1" } });
    await postJson(`${srv.url}/deliver`, { request_id: "p2", kind: "ticket.created", virtual_now: "2026-12-24T17:30:00Z", payload: { ticket_id: "T-PAUSE-ASK", order_id: "O-2" } });
    // Monday 10:00 GMT -> past Tuesday cutoff (notes already-closed box on cancel)
    await postJson(`${srv.url}/deliver`, { request_id: "p3", kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: "T-CANCEL", order_id: "O-3" } });
    await postJson(`${srv.url}/deliver`, { request_id: "p4", kind: "ticket.created", virtual_now: "2026-12-24T17:30:00Z", payload: { ticket_id: "T-ADDR", order_id: "O-4" } });
    await postJson(`${srv.url}/deliver`, { request_id: "p5", kind: "ticket.created", virtual_now: "2026-12-24T17:30:00Z", payload: { ticket_id: "T-ADDR-ASK", order_id: "O-5" } });
    await postJson(`${srv.url}/deliver`, { request_id: "p6", kind: "ticket.created", virtual_now: "2026-12-20T12:00:00Z", payload: { ticket_id: "T-CONFLICT", order_id: "O-6" } });
    await postJson(`${srv.url}/deliver`, { request_id: "p7", kind: "ticket.created", virtual_now: "2026-12-20T12:00:00Z", payload: { ticket_id: "T-SINGLE", order_id: "O-7" } });

    const pauseCall = world.calls.find((c) => c.tool === "subscription_pause");
    assert.equal(pauseCall.args.subscription_id, "s1");
    assert.equal(pauseCall.args.until_week, "2027-W03");
    assert.equal(world.calls.filter((c) => c.tool === "subscription_pause").length, 1);
    assert.equal(srv.app.store.getPackingCountsForWeek("2026-W52").Saturday.pauses, 1);

    // T-CANCEL executed once; reply mentions already-closed box & signature.
    assert.equal(world.calls.filter((c) => c.tool === "subscription_cancel").length, 1);
    const cancelReply = world.calls.find((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "T-CANCEL").args.text;
    assert.match(cancelReply, /2026-W52|cutoff/i);
    assert.ok(cancelReply.endsWith("The Larkspur Pantry team"));

    // Address updated cleanly without trailing "Thanks!".
    const addrCall = world.calls.find((c) => c.tool === "orders_update_address");
    assert.equal(addrCall.args.address, "14 Grafton Street, Dublin 2");
    assert.equal(world.calls.filter((c) => c.tool === "orders_update_address").length, 1);

    // Clarification requests set status pending with zero mutations.
    assert.equal(world.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-PAUSE-ASK").args.status, "pending");
    assert.equal(world.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-ADDR-ASK").args.status, "pending");

    // Conflicting request escalates with status open and performs no mutation.
    assert.equal(world.calls.find((c) => c.tool === "helpdesk_set_status" && c.args.ticket_id === "T-CONFLICT").args.status, "open");
    assert.ok(world.calls.some((c) => c.tool === "teamchat_post" && c.args.channel === "customer-care"));

    // "Cancel this Tuesday's box" routed to skip, not cancel.
    assert.ok(world.calls.some((c) => c.tool === "subscription_skip" && c.args.subscription_id === "s7"));
  } finally {
    await srv.stop();
    state.cleanup();
  }
});
