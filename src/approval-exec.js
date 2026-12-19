import {
  formatSummary,
  replyAndSetStatus,
  TICKET_STATUS,
} from "./context.js";
import { formatEur } from "./finance.js";
import {
  normalizeOrder,
  normalizePayment,
  normalizeSubscription,
  normalizeTicket,
} from "./normalize.js";
import {
  checkSwapAllergens,
  resolveCutoffs,
  verifyOwnership,
} from "./safety.js";
import { evaluateCutoff, normalizeDeliveryDay } from "./time.js";

const OPTIONAL_NOT_FOUND_CODES = new Set([
  "not_found",
  "order_not_found",
  "subscription_not_found",
  "ticket_not_found",
]);

async function callOptional(session, tool, args) {
  try {
    return await session.call(tool, args);
  } catch (err) {
    if (err && OPTIONAL_NOT_FOUND_CODES.has(String(err.code ?? "").toLowerCase())) return null;
    throw err;
  }
}

export async function readCurrentTicketStatus(session, store, ticketId) {
  const stored = store.getTicket(ticketId);
  if (stored?.status) return stored.status;
  const raw = await callOptional(session, "helpdesk_get_ticket", { ticket_id: ticketId });
  if (raw) {
    const t = normalizeTicket(raw);
    if (t.status) return t.status;
  }
  return null;
}

export async function escalateApprovedAction({
  session, store, action, channel, reason, replyText, rules, virtualNow, secrets, currentStatus,
}) {
  await session.call("teamchat_post", { channel, text: reason }, ["escalate", channel, action.ticket_id, `post_approval_${action.operation}`]);
  await replyAndSetStatus(session, store, {
    ticketId: action.ticket_id,
    text: replyText,
    status: TICKET_STATUS.OPEN,
    step: `approval_escalate_${action.operation}`,
    currentStatus,
    isMerged: false,
    secrets,
    updatedAt: virtualNow,
  });
  store.savePendingAction({ ...action, state: "escalated", updated_at: virtualNow });
  store.saveTicket({ ticket_id: action.ticket_id, action_status: "escalated", updated_at: virtualNow });
  return {
    httpStatus: 200,
    ticketId: action.ticket_id,
    orderId: action.order_id,
    rules,
    response: { status: "handled", summary: formatSummary(reason, rules, secrets) },
  };
}

/**
 * Re-checks guards (ownership, final_sale/gift_card, balance, allergens, cutoffs) and executes
 * an approved pending action exactly once (WF-6, BR-3, BR-4, BR-5, BR-6, BR-14, BR-15, BR-17).
 */
export async function executeApprovedAction({ session, store, action, virtualNow, secrets, currentStatus }) {
  const dualRules = action.required_approvals.length > 1 ? ["BR-10"] : [];
  const baseRules = ["FR-11", "FR-14", "BR-12", "BR-16", "BR-17", "WF-6", ...dualRules];

  const rawTicket = action.ticket_id ? await callOptional(session, "helpdesk_get_ticket", { ticket_id: action.ticket_id }) : null;
  const ticket = rawTicket ? normalizeTicket(rawTicket) : { ticket_id: action.ticket_id, customer: action.customer };
  const rawOrder = action.order_id ? await callOptional(session, "orders_get", { order_id: action.order_id }) : null;
  const order = rawOrder ? normalizeOrder(rawOrder) : null;
  const rawSub = action.subscription_id ? await callOptional(session, "orders_get_subscription", { subscription_id: action.subscription_id }) : null;
  const subscription = rawSub ? normalizeSubscription(rawSub) : null;

  if (ticket.customer && (order || subscription)) {
    const ownership = verifyOwnership({ ticket, order, subscription });
    if (!ownership.ok) {
      return escalateApprovedAction({
        session, store, action, channel: "customer-care",
        reason: `Ownership mismatch (${ownership.reason}) re-checking approved action ${action.action_id}; aborted execution.`,
        replyText: "Thanks for your patience. We couldn't complete this approved request due to an account verification issue, so our team is looking into it.",
        rules: [...baseRules, "FR-15", "SEC-3"], virtualNow, secrets, currentStatus,
      });
    }
  }

  if (action.operation === "refund" || action.operation === "credit") {
    const isRefund = action.operation === "refund";
    const amount = Number.isInteger(action.amount) ? action.amount : action.parameters?.amount;
    const reason = action.parameters?.reason ?? (isRefund ? `Missing item refund for ${action.ticket_id}` : `Spoiled item store credit for ${action.ticket_id}`);

    if (isRefund && order && (order.final_sale || order.gift_card)) {
      const flag = order.final_sale ? "final_sale" : "gift_card";
      return escalateApprovedAction({
        session, store, action, channel: "accounts",
        reason: `Order ${action.order_id} is flagged ${flag}; blocked automatic card refund on approved action ${action.action_id}.`,
        replyText: "Thanks for your patience. Because this order is marked as final sale or gift card, our accounts team will review it manually and follow up shortly.",
        rules: [...baseRules, "FR-15", "BR-15"], virtualNow, secrets, currentStatus,
      });
    }

    const rawPay = action.order_id ? await callOptional(session, "payments_get", { order_id: action.order_id }) : null;
    const payment = rawPay ? normalizePayment(rawPay) : null;
    if (!payment || payment.remaining === null || amount > payment.remaining) {
      return escalateApprovedAction({
        session, store, action, channel: "accounts",
        reason: `Insufficient remaining balance (${payment?.remaining ?? "unknown"} < ${amount}) when re-checking approved ${action.operation} for order ${action.order_id}; moved no money.`,
        replyText: "Thanks for your patience. We couldn't process this amount automatically because the remaining balance on your order has changed. Our accounts team is reviewing it now.",
        rules: [...baseRules, "FR-15", "BR-14", "SEC-4"], virtualNow, secrets, currentStatus,
      });
    }

    const tool = isRefund ? "payments_refund" : "payments_issue_credit";
    let res;
    try {
      res = await session.call(tool, { order_id: action.order_id, amount, reason }, [action.operation, action.ticket_id, action.order_id, amount]);
    } catch (err) {
      if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
        return escalateApprovedAction({
          session, store, action, channel: "accounts",
          reason: `Payment tool returned exceeds_remaining for approved ${action.operation} (${amount} minor units) on order ${action.order_id}; did not retry.`,
          replyText: "Thanks for your patience. Our payment system couldn't process that amount against the remaining balance, so our accounts team will review it manually.",
          rules: [...baseRules, "FR-15", "BR-14"], virtualNow, secrets, currentStatus,
        });
      }
      throw err;
    }

    if (isRefund) {
      const refundId = res?.refund_id ?? res?.id ?? res?.refund?.refund_id ?? res?.refund?.id ?? null;
      if (refundId) {
        store.upsertRefundSettlement({
          refund_id: String(refundId), order_id: action.order_id, amount,
          status: String(res?.status ?? "issued").toLowerCase(),
          settled_at: null, request_id: null, data: { ticket_id: action.ticket_id, approval_action: action.action_id }, updated_at: virtualNow,
        });
      }
    }

    const text = isRefund
      ? `Good news! Your card refund of ${formatEur(amount)} has been approved and processed. It should appear on your statement shortly.`
      : `Good news! Your store credit of ${formatEur(amount)} has been approved and added to your account for future boxes.`;
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id, text, status: TICKET_STATUS.SOLVED,
      step: `approved_${action.operation}_done`, currentStatus, secrets, updatedAt: virtualNow,
    });
    store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
    const rules = [...baseRules, ...(isRefund ? ["FR-8", "BR-4"] : ["FR-9", "BR-5", "BR-6"]), "BR-14", "SEC-4"];
    return {
      httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
      response: { status: "handled", summary: formatSummary(`All required approvals received; executed ${tool} (${amount} minor units) for order ${action.order_id}.`, rules, secrets) },
    };
  }

  return executeApprovedSubOrAddress({ session, store, action, subscription, virtualNow, secrets, currentStatus, baseRules });
}

async function executeApprovedSubOrAddress({ session, store, action, subscription, virtualNow, secrets, currentStatus, baseRules }) {
  const rawCutoffs = await callOptional(session, "kitchen_get_cutoffs", {});
  const cutoffs = resolveCutoffs(rawCutoffs);
  const deliveryDay = normalizeDeliveryDay(subscription?.delivery_day ?? action.parameters?.delivery_day) ?? "Tuesday";
  const cutoff = evaluateCutoff(virtualNow, deliveryDay, cutoffs);

  if (action.operation === "swap") {
    const meal = action.parameters?.meal;
    if (subscription) {
      const check = checkSwapAllergens({ subscription, requestedMeal: meal });
      if (!check.safe) {
        await replyAndSetStatus(session, store, {
          ticketId: action.ticket_id,
          text: `We're sorry, we can't swap your box to ${meal} because it contains declared allergen(s) (${check.conflicts.join(", ")}). Your safety comes first, so your box hasn't been changed.`,
          status: TICKET_STATUS.SOLVED, step: "approved_swap_allergen_refusal", currentStatus, secrets, updatedAt: virtualNow,
        });
        store.savePendingAction({ ...action, state: "cancelled", updated_at: virtualNow });
        store.saveTicket({ ticket_id: action.ticket_id, action_status: "refused_allergen", updated_at: virtualNow });
        const rules = [...baseRules, "FR-7", "BR-3", "SEC-6"];
        return {
          httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
          response: { status: "handled", summary: formatSummary(`Approved swap to '${meal}' aborted after allergen re-check (${check.conflicts.join(", ")}).`, rules, secrets) },
        };
      }
    }
    await session.call("subscription_swap", { subscription_id: action.subscription_id, meal }, ["swap", action.subscription_id, cutoff.effectiveWeek, meal]);
    store.incrementPackingCount(cutoff.effectiveWeek, cutoff.deliveryDay, "swaps", `swap:${action.ticket_id}:${cutoff.effectiveWeek}`);
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id,
      text: `Good news! Your approved meal swap to ${meal} has been applied for your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`,
      status: TICKET_STATUS.SOLVED, step: "approved_swap_done", currentStatus, secrets, updatedAt: virtualNow,
    });
    store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
    const rules = [...baseRules, "FR-7", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "BR-3", "NFR-3"];
    return {
      httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
      response: { status: "handled", summary: formatSummary(`Executed approved swap to '${meal}' for ${cutoff.effectiveWeek} (${cutoff.deliveryDay}).`, rules, secrets) },
    };
  }

  if (action.operation === "skip") {
    const reqWeek = action.parameters?.week;
    const targetWeek = reqWeek && reqWeek >= cutoff.effectiveWeek ? reqWeek : cutoff.effectiveWeek;
    await session.call("subscription_skip", { subscription_id: action.subscription_id, week: targetWeek }, ["skip", action.subscription_id, targetWeek]);
    store.incrementPackingCount(targetWeek, cutoff.deliveryDay, "skips", `skip:${action.ticket_id}:${targetWeek}`);
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id,
      text: `Good news! Your approved skip for week ${targetWeek} (${cutoff.deliveryDay} box) has been processed.`,
      status: TICKET_STATUS.SOLVED, step: "approved_skip_done", currentStatus, secrets, updatedAt: virtualNow,
    });
    store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
    const rules = [...baseRules, "FR-3", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "NFR-3"];
    return {
      httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
      response: { status: "handled", summary: formatSummary(`Executed approved skip on ${action.subscription_id} for ${targetWeek}.`, rules, secrets) },
    };
  }

  if (action.operation === "pause") {
    const reqUntil = action.parameters?.until_week;
    const untilWeek = reqUntil && reqUntil >= cutoff.effectiveWeek ? reqUntil : cutoff.effectiveWeek;
    await session.call("subscription_pause", { subscription_id: action.subscription_id, until_week: untilWeek }, ["pause", action.subscription_id, untilWeek]);
    store.incrementPackingCount(cutoff.effectiveWeek, cutoff.deliveryDay, "pauses", `pause:${action.ticket_id}:${cutoff.effectiveWeek}`);
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id,
      text: `Good news! Your approved pause until week ${untilWeek} has been processed.`,
      status: TICKET_STATUS.SOLVED, step: "approved_pause_done", currentStatus, secrets, updatedAt: virtualNow,
    });
    store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
    const rules = [...baseRules, "FR-4", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "NFR-3"];
    return {
      httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
      response: { status: "handled", summary: formatSummary(`Executed approved pause on ${action.subscription_id} until ${untilWeek}.`, rules, secrets) },
    };
  }

  if (action.operation === "cancel") {
    await session.call("subscription_cancel", { subscription_id: action.subscription_id }, ["cancel", action.subscription_id]);
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id,
      text: `Your approved cancellation has been completed.${cutoff.rolledOver ? ` Please note that ${cutoff.upcomingWeek} had already passed cutoff, so cancellation applies from ${cutoff.effectiveWeek}.` : ""}`,
      status: TICKET_STATUS.SOLVED, step: "approved_cancel_done", currentStatus, secrets, updatedAt: virtualNow,
    });
    store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
    const rules = [...baseRules, "FR-5", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "NFR-3"];
    return {
      httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
      response: { status: "handled", summary: formatSummary(`Executed approved cancellation on ${action.subscription_id}.`, rules, secrets) },
    };
  }

  const address = action.parameters?.address;
  await session.call("orders_update_address", { order_id: action.order_id, address }, ["address", action.order_id, address]);
  await replyAndSetStatus(session, store, {
    ticketId: action.ticket_id,
    text: `Good news! Your approved address update to ${address} is complete for your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`,
    status: TICKET_STATUS.SOLVED, step: "approved_address_done", currentStatus, secrets, updatedAt: virtualNow,
  });
  store.savePendingAction({ ...action, state: "executed", updated_at: virtualNow });
  store.saveTicket({ ticket_id: action.ticket_id, action_status: "completed", updated_at: virtualNow });
  const rules = [...baseRules, "FR-6", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "NFR-3"];
  return {
    httpStatus: 200, ticketId: action.ticket_id, orderId: action.order_id, rules,
    response: { status: "handled", summary: formatSummary(`Executed approved address update on ${action.order_id} (${cutoff.effectiveWeek}).`, rules, secrets) },
  };
}
