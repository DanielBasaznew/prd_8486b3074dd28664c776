import {
  formatSummary,
  replyAndSetStatus,
  TICKET_STATUS,
} from "./context.js";
import {
  ACCOUNTS_THRESHOLD,
  computeRequiredApprovals,
  formatEur,
  hasPhotoEvidence,
  resolveMealPrice,
} from "./finance.js";
import { requestRequiredApprovals } from "./approvals.js";

/**
 * WF-4: Missing-item card refund workflow (FR-8, FR-10, BR-4, BR-7, BR-9, BR-10, BR-14, BR-15, BR-19, SEC-4).
 */
export async function handleMissingItemRefund({
  session,
  store,
  activeTicket,
  order,
  subscription,
  payment,
  virtualNow,
  secrets,
  mergeRules = [],
  mergedNote = "",
  intent = "missing_item",
  escalateToStaff,
}) {
  if (!order?.order_id) {
    const rules = ["FR-1", "FR-8", "FR-14", "FR-15", "BR-12", "BR-16", "WF-4", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: null, channel: "accounts",
      reason: `Missing-item refund requested on ticket ${activeTicket.ticket_id} with no linked order${mergedNote}.`,
      replyText: "Thanks for getting in touch. We couldn't locate the order for this refund request, so our accounts team will review it shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "refund_no_order",
    });
  }

  // Block automatic card refunds on final_sale or gift_card orders (BR-15, AC-31).
  if (order.final_sale || order.gift_card) {
    const flag = order.final_sale ? "final_sale" : "gift_card";
    const rules = ["FR-1", "FR-8", "FR-14", "FR-15", "BR-12", "BR-15", "BR-16", "WF-4", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
      reason: `Order ${order.order_id} (ticket ${activeTicket.ticket_id}) is flagged ${flag}; blocked automatic card refund and escalated to accounts${mergedNote}.`,
      replyText: "Thanks for reaching out. Because this order is marked as final sale or gift card, we haven't issued an automatic refund. Our accounts team is reviewing it and will be in touch shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "refund_blocked_flag",
    });
  }

  // Require unambiguous meal price in integer minor units (BR-19, AC-33).
  // When authoritative order/payment records already hit the >= €300.00 #accounts threshold
  // on an explicit high-value refund request (or a missing-item claim explicitly demanding
  // >= €300 / full order refund, e.g. AC-35), enforce approval gating from authoritative
  // records without moving money.
  const ticketText = String(activeTicket?.text ?? "");
  const eurMention = /(?:€|\beur\s*)(\d+(?:\.\d{1,2})?)/i.exec(ticketText);
  const claimsHighValue = Boolean(
    (eurMention && Number.parseFloat(eurMention[1]) >= 300) ||
    /\b(full\s+refund|whole\s+order|entire\s+order|all\s+of\s+it)\b/i.test(ticketText),
  );
  const priceResult = resolveMealPrice({ order, subscription, ticket: activeTicket });
  if (!priceResult.ok) {
    if (
      (intent === "refund_request" || (intent === "missing_item" && claimsHighValue)) &&
      Number.isInteger(order.total) &&
      order.total >= ACCOUNTS_THRESHOLD &&
      payment &&
      Number.isInteger(payment.remaining) &&
      payment.remaining >= ACCOUNTS_THRESHOLD
    ) {
      const authAmount = Math.min(order.total, payment.remaining);
      const requiredApprovals = computeRequiredApprovals({ order, subscription, amount: authAmount });
      const reason = `High-value refund request (${formatEur(authAmount)} per authoritative order/payment records) for ticket ${activeTicket.ticket_id} on order ${order.order_id}`;
      return requestRequiredApprovals({
        session, store, ticket: activeTicket, order, subscription,
        operation: "refund", parameters: { amount: authAmount, reason }, amount: authAmount,
        channels: requiredApprovals, virtualNow, secrets, mergedNote,
        extraRules: ["FR-8", "BR-4", "BR-14", "WF-4", ...mergeRules],
      });
    }
    const rules = ["FR-1", "FR-8", "FR-14", "FR-15", "BR-12", "BR-16", "BR-19", "WF-4", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
      reason: `Meal price could not be unambiguously determined (${priceResult.reason}) for refund on order ${order.order_id}, ticket ${activeTicket.ticket_id}; escalated to accounts without guessing${mergedNote}.`,
      replyText: "Thanks for letting us know. We're checking the exact item pricing on your order with our accounts team before processing a refund, and we'll follow up shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "refund_ambiguous_price",
    });
  }

  const amount = priceResult.amount;

  // Verify remaining payment balance before any approval or refund (BR-14, SEC-4, AC-30).
  if (!payment || payment.remaining === null || !Number.isInteger(payment.remaining) || amount > payment.remaining) {
    const rules = ["FR-1", "FR-8", "FR-14", "FR-15", "BR-12", "BR-14", "BR-16", "SEC-4", "WF-4", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
      reason: `Refund amount ${amount} minor units exceeds remaining balance (${payment?.remaining ?? "unknown"}) on order ${order.order_id}, ticket ${activeTicket.ticket_id}; escalated to accounts without moving money${mergedNote}.`,
      replyText: "Thanks for reaching out. We couldn't issue this refund automatically because it exceeds the remaining balance on your order. Our accounts team is reviewing it now and will update you shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "refund_exceeds_remaining",
    });
  }

  const requiredApprovals = computeRequiredApprovals({ order, subscription, amount });
  if (requiredApprovals.length > 0) {
    const reason = `Missing-item card refund (${formatEur(amount)}) for ticket ${activeTicket.ticket_id} on order ${order.order_id}`;
    return requestRequiredApprovals({
      session, store, ticket: activeTicket, order, subscription,
      operation: "refund", parameters: { amount, reason }, amount,
      channels: requiredApprovals, virtualNow, secrets, mergedNote,
      extraRules: ["FR-8", "BR-4", "BR-14", "WF-4", ...mergeRules],
    });
  }

  const refundReason = `Missing item refund for ticket ${activeTicket.ticket_id}`;
  let res;
  try {
    res = await session.call(
      "payments_refund",
      { order_id: order.order_id, amount, reason: refundReason },
      ["refund", activeTicket.ticket_id, order.order_id, amount],
    );
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
      const rules = ["FR-1", "FR-8", "FR-14", "FR-15", "BR-12", "BR-14", "BR-16", "WF-4", ...mergeRules];
      return escalateToStaff({
        session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
        reason: `payments_refund returned exceeds_remaining for ${amount} minor units on order ${order.order_id}, ticket ${activeTicket.ticket_id}; did not retry and escalated to accounts${mergedNote}.`,
        replyText: "Thanks for reaching out. Our payment system couldn't complete this refund against the remaining balance, so our accounts team will review it manually and follow up shortly.",
        actionStatus: "escalated", rules, virtualNow, secrets, step: "refund_exceeds_remaining_err",
      });
    }
    throw err;
  }

  const refundId = res?.refund_id ?? res?.id ?? res?.refund?.refund_id ?? res?.refund?.id ?? null;
  if (refundId) {
    store.upsertRefundSettlement({
      refund_id: String(refundId),
      order_id: order.order_id,
      amount,
      status: String(res?.status ?? "issued").toLowerCase(),
      settled_at: null,
      request_id: null,
      data: { ticket_id: activeTicket.ticket_id },
      updated_at: virtualNow,
    });
  }

  await replyAndSetStatus(session, store, {
    ticketId: activeTicket.ticket_id,
    text: `We're sorry about the missing item! We've issued a card refund of ${formatEur(amount)} to your original payment method. It should appear on your statement shortly.`,
    status: TICKET_STATUS.SOLVED,
    step: "refund_done",
    currentStatus: activeTicket.status || null,
    secrets,
    updatedAt: virtualNow,
  });
  store.saveTicket({
    ticket_id: activeTicket.ticket_id,
    order_id: order.order_id,
    action_status: "completed",
    data: { intent: "missing_item", amount, refund_id: refundId },
    updated_at: virtualNow,
  });
  const rules = ["FR-1", "FR-8", "FR-14", "BR-4", "BR-7", "BR-12", "BR-14", "BR-16", "SEC-4", "WF-4", ...mergeRules];
  return {
    httpStatus: 200,
    rules,
    response: {
      status: "handled",
      summary: formatSummary(
        `Issued card refund of ${amount} minor units (${formatEur(amount)}) on order ${order.order_id} for ticket ${activeTicket.ticket_id}${mergedNote}.`,
        rules,
        secrets,
      ),
    },
  };
}

/**
 * WF-5: Photo-gated spoiled-item store credit workflow (FR-9, FR-10, BR-5, BR-6, BR-8, BR-9, BR-10, BR-14, BR-17, BR-19, SEC-4).
 */
export async function handleSpoiledItemCredit({
  session,
  store,
  incomingTicket,
  activeTicket,
  order,
  subscription,
  payment,
  virtualNow,
  secrets,
  mergeRules = [],
  mergedNote = "",
  escalateToStaff,
}) {
  // Strictly gate store credit on verified photo evidence from ticket payload (BR-5, SEC-3, AC-12).
  if (!hasPhotoEvidence(activeTicket) && !hasPhotoEvidence(incomingTicket)) {
    await replyAndSetStatus(session, store, {
      ticketId: activeTicket.ticket_id,
      text: "We're really sorry to hear your food arrived in poor condition! Could you please send us a quick photo of the spoiled item? Once we have that, we'll be happy to arrange store credit for you straight away.",
      status: TICKET_STATUS.PENDING,
      step: "credit_awaiting_photo",
      currentStatus: activeTicket.status || null,
      secrets,
      updatedAt: virtualNow,
    });
    store.saveTicket({
      ticket_id: activeTicket.ticket_id,
      order_id: order?.order_id ?? null,
      action_status: "awaiting_photo",
      data: { intent: "spoiled_item" },
      updated_at: virtualNow,
    });
    const rules = ["FR-1", "FR-9", "FR-14", "BR-5", "BR-12", "BR-16", "WF-5", ...mergeRules];
    return {
      httpStatus: 200,
      rules,
      response: {
        status: "handled",
        summary: formatSummary(
          `Spoiled-item claim on ticket ${activeTicket.ticket_id} lacked verified photo evidence; moved no money, asked for a photo, and set status pending${mergedNote}.`,
          rules,
          secrets,
        ),
      },
    };
  }

  if (!order?.order_id) {
    const rules = ["FR-1", "FR-9", "FR-14", "FR-15", "BR-12", "BR-16", "WF-5", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: null, channel: "accounts",
      reason: `Spoiled-item store credit requested on ticket ${activeTicket.ticket_id} with no linked order${mergedNote}.`,
      replyText: "Thanks for sending the photo. We couldn't locate the order for this request, so our accounts team will review it shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "credit_no_order",
    });
  }

  const priceResult = resolveMealPrice({ order, subscription, ticket: activeTicket });
  if (!priceResult.ok) {
    const rules = ["FR-1", "FR-9", "FR-14", "FR-15", "BR-12", "BR-16", "BR-19", "WF-5", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
      reason: `Meal price could not be unambiguously determined (${priceResult.reason}) for spoiled-item credit on order ${order.order_id}, ticket ${activeTicket.ticket_id}; escalated to accounts without guessing${mergedNote}.`,
      replyText: "Thanks for sending the photo. We're checking the exact item pricing on your order with our accounts team before issuing store credit, and we'll follow up shortly.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "credit_ambiguous_price",
    });
  }

  const amount = priceResult.amount;

  if (!payment || payment.remaining === null || !Number.isInteger(payment.remaining) || amount > payment.remaining) {
    const rules = ["FR-1", "FR-9", "FR-14", "FR-15", "BR-12", "BR-14", "BR-16", "SEC-4", "WF-5", ...mergeRules];
    return escalateToStaff({
      session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
      reason: `Store credit amount ${amount} minor units exceeds remaining balance (${payment?.remaining ?? "unknown"}) on order ${order.order_id}, ticket ${activeTicket.ticket_id}; escalated to accounts without moving money${mergedNote}.`,
      replyText: "Thanks for sending the photo. We couldn't issue this store credit automatically against the remaining balance on your order. Our accounts team is reviewing it now.",
      actionStatus: "escalated", rules, virtualNow, secrets, step: "credit_exceeds_remaining",
    });
  }

  const requiredApprovals = computeRequiredApprovals({ order, subscription, amount });
  if (requiredApprovals.length > 0) {
    const reason = `Spoiled-item store credit (${formatEur(amount)}) for ticket ${activeTicket.ticket_id} on order ${order.order_id}`;
    return requestRequiredApprovals({
      session, store, ticket: activeTicket, order, subscription,
      operation: "credit", parameters: { amount, reason }, amount,
      channels: requiredApprovals, virtualNow, secrets, mergedNote,
      extraRules: ["FR-9", "BR-5", "BR-6", "BR-14", "WF-5", ...mergeRules],
    });
  }

  const creditReason = `Spoiled item store credit for ticket ${activeTicket.ticket_id}`;
  try {
    await session.call(
      "payments_issue_credit",
      { order_id: order.order_id, amount, reason: creditReason },
      ["credit", activeTicket.ticket_id, order.order_id, amount],
    );
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
      const rules = ["FR-1", "FR-9", "FR-14", "FR-15", "BR-12", "BR-14", "BR-16", "WF-5", ...mergeRules];
      return escalateToStaff({
        session, store, ticket: activeTicket, orderId: order.order_id, channel: "accounts",
        reason: `payments_issue_credit returned exceeds_remaining for ${amount} minor units on order ${order.order_id}, ticket ${activeTicket.ticket_id}; did not retry and escalated to accounts${mergedNote}.`,
        replyText: "Thanks for sending the photo. Our payment system couldn't issue this store credit against the remaining balance, so our accounts team will review it manually.",
        actionStatus: "escalated", rules, virtualNow, secrets, step: "credit_exceeds_remaining_err",
      });
    }
    throw err;
  }

  await replyAndSetStatus(session, store, {
    ticketId: activeTicket.ticket_id,
    text: `Thank you for sharing the photo, and we're sorry for the trouble. We've added ${formatEur(amount)} in store credit to your account for your future boxes (store credit cannot be paid out as cash).`,
    status: TICKET_STATUS.SOLVED,
    step: "credit_done",
    currentStatus: activeTicket.status || null,
    secrets,
    updatedAt: virtualNow,
  });
  store.saveTicket({
    ticket_id: activeTicket.ticket_id,
    order_id: order.order_id,
    action_status: "completed",
    data: { intent: "spoiled_item", amount },
    updated_at: virtualNow,
  });
  const rules = ["FR-1", "FR-9", "FR-14", "BR-5", "BR-6", "BR-12", "BR-14", "BR-16", "BR-17", "SEC-4", "WF-5", ...mergeRules];
  return {
    httpStatus: 200,
    rules,
    response: {
      status: "handled",
      summary: formatSummary(
        `Issued store credit of ${amount} minor units (${formatEur(amount)}, never cash) on order ${order.order_id} for photo-verified spoiled item on ticket ${activeTicket.ticket_id}${mergedNote}.`,
        rules,
        secrets,
      ),
    },
  };
}
