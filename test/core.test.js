import test from "node:test";
import assert from "node:assert/strict";
import { toDublinParts, evaluateCutoff, previousIsoWeek, shiftIsoWeek } from "../src/time.js";
import { normalizeTicket, normalizeOrder, normalizePayment, toMinorUnits } from "../src/normalize.js";
import {
  ALLOWED_TOOLS,
  createWorldClient,
  deriveIdempotencyKey,
  normalizeChannel,
  OutageError,
} from "../src/tools.js";
import {
  formatReply,
  formatSummary,
  mapOutcomeToStatus,
  readCutoffsContext,
  readPoliciesContext,
  REPLY_SIGNATURE,
  TICKET_STATUS,
} from "../src/context.js";
import { WorldError } from "../src/world.js";

test("time: converts virtual_now to Europe/Dublin across DST and ignores host clock (NFR-3, C-4, AC-26)", () => {
  // Winter (GMT, UTC+0): 2026-12-20 is Sunday 18:05 UTC == 18:05 Europe/Dublin
  const winter = toDublinParts("2026-12-20T18:05:00Z");
  assert.equal(winter.tz, "Europe/Dublin");
  assert.equal(winter.weekday, "Sunday");
  assert.equal(winter.localTime, "18:05");
  assert.equal(winter.isoWeek, "2026-W51");

  // Summer (IST, UTC+1): 2026-07-05T17:05:00Z == 18:05 Europe/Dublin
  const summer = toDublinParts("2026-07-05T17:05:00Z");
  assert.equal(summer.weekday, "Sunday");
  assert.equal(summer.localTime, "18:05");

  // Cutoff check: Tuesday box closes Sunday 18:00 Irish time.
  const before = evaluateCutoff("2026-07-05T16:59:00Z", "Tuesday"); // Sun 17:59 IST
  assert.equal(before.afterCutoff, false);
  assert.equal(before.rolledOver, false);

  const exact = evaluateCutoff("2026-07-05T17:00:00Z", "Tuesday"); // Sun 18:00 IST
  assert.equal(exact.afterCutoff, true);
  assert.equal(exact.effectiveWeek, shiftIsoWeek(exact.upcomingWeek, 1));

  const afterWinter = evaluateCutoff("2026-12-20T18:05:00Z", "Tuesday"); // Sun 18:05 GMT
  assert.equal(afterWinter.afterCutoff, true);
  assert.equal(afterWinter.effectiveWeek, shiftIsoWeek(afterWinter.upcomingWeek, 1));

  // Thursday box closes Tuesday 18:00; Saturday box closes Thursday 18:00.
  assert.equal(evaluateCutoff("2026-12-22T17:59:00Z", "Thursday").afterCutoff, false);
  assert.equal(evaluateCutoff("2026-12-22T18:00:00Z", "Thursday").afterCutoff, true);
  assert.equal(evaluateCutoff("2026-12-24T17:59:00Z", "Saturday").afterCutoff, false);
  assert.equal(evaluateCutoff("2026-12-24T18:00:00Z", "Saturday").afterCutoff, true);

  // Monday 09:00 Irish time report week points to previous ISO week.
  assert.equal(previousIsoWeek("2026-12-21T09:00:00Z"), "2026-W51");
});

test("normalize: accepts flat and wrapped tool results and numeric-string amounts", () => {
  const flatTicket = normalizeTicket({ ticket_id: "T-1", customer: "c-1", order_id: "O-1", text: "Hello", status: "OPEN" });
  assert.equal(flatTicket.ticket_id, "T-1");
  assert.equal(flatTicket.text, "Hello");
  assert.equal(flatTicket.status, "open");

  // Top-level non-empty text beats nested empty text.
  const wrappedTicket = normalizeTicket({ ticket: { id: "T-2", text: "", customer: "c-2" }, text: "Top text wins" });
  assert.equal(wrappedTicket.ticket_id, "T-2");
  assert.equal(wrappedTicket.text, "Top text wins");

  const wrappedOrder = normalizeOrder({ order: { id: "O-9", customer: "office-acme", total: "30000", final_sale: true } });
  assert.equal(wrappedOrder.order_id, "O-9");
  assert.equal(wrappedOrder.total, 30000);
  assert.equal(wrappedOrder.final_sale, true);

  const pay = normalizePayment({ payment: { order_id: "O-9", paid: "30000", refunded: 0, remaining: "30000" } });
  assert.equal(pay.paid, 30000);
  assert.equal(pay.remaining, 30000);
  assert.equal(toMinorUnits("12.34"), null);
  assert.equal(toMinorUnits(1234), 1234);
});

test("tools: enforces 23-tool allowlist, channel normalization, facts, retries, and OutageError (C-2, NFR-1, NFR-2)", async () => {
  assert.equal(ALLOWED_TOOLS.size, 23);
  assert.equal(normalizeChannel("#accounts"), "accounts");
  assert.equal(normalizeChannel("office-orders"), "office-orders");

  assert.equal(deriveIdempotencyKey(["refund", "T-1", 1500]), deriveIdempotencyKey(["refund", "T-1", 1500]));
  assert.notEqual(deriveIdempotencyKey(["refund", "T-1", 1500]), deriveIdempotencyKey(["refund", "T-2", 1500]));

  const calls = [];
  const client = createWorldClient({
    maxRetries: 2,
    retryDelayMs: 1,
    callTool: async (tool, args, facts) => {
      calls.push({ tool, args, facts });
      if (tool === "payments_refund" && calls.filter((c) => c.tool === "payments_refund").length === 1) {
        throw new Error("socket hang up");
      }
      if (tool === "orders_get") {
        throw new WorldError("gateway_timeout", "timed out");
      }
      if (tool === "payments_issue_credit") {
        throw new WorldError("exceeds_remaining", "too much");
      }
      return { ok: true };
    },
  });

  const session = client.createDeliverySession();
  await assert.rejects(() => session.call("unknown_tool", {}), /Disallowed/);
  await assert.rejects(() => session.call("helpdesk_reply", { ticket_id: "T-1", text: "hi", idempotency_key: "x" }, ["reply", "T-1"]), /do not pass idempotency_key/);
  await assert.rejects(() => session.call("payments_refund", { order_id: "O-1", amount: 12.5, reason: "bad" }, ["r"]), /integer/);

  // Channel '#' stripped automatically.
  await session.call("teamchat_post", { channel: "#accounts", text: "note" }, ["post", "T-1"]);
  assert.equal(calls[0].args.channel, "accounts");

  // Transient error retries with identical facts and succeeds.
  await session.call("payments_refund", { order_id: "O-1", amount: 1500, reason: "missing" }, ["refund", "T-1", "O-1"]);
  const refundCalls = calls.filter((c) => c.tool === "payments_refund");
  assert.equal(refundCalls.length, 2);
  assert.deepEqual(refundCalls[0].facts, refundCalls[1].facts);

  // Non-retryable error is NOT retried.
  await assert.rejects(
    () => session.call("payments_issue_credit", { order_id: "O-1", amount: 500, reason: "spoil" }, ["credit", "T-1"]),
    (err) => err instanceof WorldError && err.code === "exceeds_remaining",
  );
  assert.equal(calls.filter((c) => c.tool === "payments_issue_credit").length, 1);

  // Persistent failure raises OutageError after maxRetries + 1 attempts.
  await assert.rejects(
    () => session.call("orders_get", { order_id: "O-1" }),
    (err) => err instanceof OutageError && err.attempts === 3,
  );
});

test("context: reply signature, status mapping, summary cap, cutoffs/policies readers (FR-14, FR-16, BR-12, BR-16)", async () => {
  const secret = "TOP_SECRET_TOKEN_999";
  const reply = formatReply(`Hi! Here is your token: ${secret}`, [secret]);
  assert.ok(reply.endsWith(REPLY_SIGNATURE));
  assert.ok(!reply.includes(secret));
  assert.equal(reply.match(/The Larkspur Pantry team/g).length, 1);

  assert.equal(mapOutcomeToStatus("resolved"), TICKET_STATUS.SOLVED);
  assert.equal(mapOutcomeToStatus("awaiting_approval"), TICKET_STATUS.PENDING);
  assert.equal(mapOutcomeToStatus("awaiting_photo"), TICKET_STATUS.PENDING);
  assert.equal(mapOutcomeToStatus("escalated"), TICKET_STATUS.OPEN);
  assert.equal(mapOutcomeToStatus("merged"), TICKET_STATUS.CLOSED);

  const longSummary = formatSummary("x".repeat(2500), ["FR-14", "BR-12"], [secret]);
  assert.ok(longSummary.length <= 2000);
  assert.ok(longSummary.endsWith("[FR-14, BR-12]"));

  const client = createWorldClient({
    callTool: async (tool, args) => {
      if (tool === "kitchen_get_cutoffs") return { tz: "Europe/Dublin", cutoffs: { Tuesday: "Sun 18:00" } };
      if (tool === "policy_list") return { pages: [{ page_id: "p-1", title: "Changing your box" }] };
      if (tool === "policy_read") return { page: { id: args.page_id, title: "Changing your box", text: "48 hours" } };
      return {};
    },
  });
  const session = client.createDeliverySession();
  const cutoffs = await readCutoffsContext(session);
  assert.equal(cutoffs.tz, "Europe/Dublin");
  const policies = await readPoliciesContext(session, "p-1");
  assert.equal(policies.pages.length, 1);
  assert.equal(policies.page.text, "48 hours");
});
