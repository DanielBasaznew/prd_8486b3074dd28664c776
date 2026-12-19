import {
  formatSummary,
  replyAndSetStatus,
  TICKET_STATUS,
} from "./context.js";
import { ACCOUNTS_THRESHOLD, formatEur } from "./finance.js";
import { normalizeApproval } from "./normalize.js";
import { executeApprovedAction, readCurrentTicketStatus } from "./approval-exec.js";

function extractApprovalId(result) {
  if (!result || typeof result !== "object") return null;
  return result.approval_id ?? result.id ?? result.approval?.approval_id ?? result.approval?.id ?? null;
}

/**
 * Requests one or more required approvals (#office-orders and/or #accounts),
 * persists pending_actions, notifies the customer review is underway, sets ticket pending, and returns deferred (FR-10, BR-7, BR-8, BR-9, BR-10).
 */
export async function requestRequiredApprovals({
  session,
  store,
  ticket,
  order,
  subscription = null,
  operation,
  parameters = {},
  amount = 0,
  channels = [],
  virtualNow,
  secrets,
  mergedNote = "",
  extraRules = [],
}) {
  const approvalStatuses = {};
  const approvalIds = [];

  for (const channel of channels) {
    const cleanChannel = channel.replace(/^#+/, "");
    const amountLabel = amount > 0 ? ` for ${formatEur(amount)}` : "";
    const reasonText = cleanChannel === "office-orders"
      ? `Office order ${operation.replace("_", " ")}${amountLabel} for ${order?.customer ?? subscription?.customer} on order ${order?.order_id ?? "unknown"} (ticket ${ticket.ticket_id}).`
      : `High-value ${operation.replace("_", " ")}${amountLabel} (${amount} minor units) on order ${order?.order_id ?? "unknown"} (ticket ${ticket.ticket_id}).`;

    const res = await session.call(
      "teamchat_request_approval",
      {
        channel: cleanChannel,
        subject: ticket.ticket_id,
        amount,
        reason: reasonText,
      },
      ["approval", cleanChannel, ticket.ticket_id, operation, amount || (parameters.effective_week ?? "none")],
    );
    const approvalId = extractApprovalId(res) ?? `pending-${ticket.ticket_id}-${cleanChannel}-${operation}`;
    approvalStatuses[approvalId] = "pending";
    approvalIds.push(approvalId);
  }

  const actionId = `act:${ticket.ticket_id}:${operation}`;
  store.savePendingAction({
    action_id: actionId,
    ticket_id: ticket.ticket_id,
    order_id: order?.order_id ?? null,
    subscription_id: subscription?.subscription_id ?? null,
    customer: order?.customer ?? subscription?.customer ?? ticket.customer,
    operation,
    parameters,
    amount,
    required_approvals: channels.map((c) => c.replace(/^#+/, "")),
    approval_statuses: approvalStatuses,
    state: "waiting",
    created_at: virtualNow,
    updated_at: virtualNow,
  });

  const label = operation === "refund"
    ? `card refund of ${formatEur(amount)}`
    : operation === "credit"
      ? `store credit of ${formatEur(amount)}`
      : `${operation.replace("_", " ")} request`;

  await replyAndSetStatus(session, store, {
    ticketId: ticket.ticket_id,
    text: `Thank you for getting in touch. Your ${label} is currently under review by our team for approval, and we will update you as soon as a decision is made.`,
    status: TICKET_STATUS.PENDING,
    step: `approval_${operation}`,
    currentStatus: ticket.status || null,
    isMerged: false,
    secrets,
    updatedAt: virtualNow,
  });

  store.saveTicket({
    ticket_id: ticket.ticket_id,
    action_status: "awaiting_approval",
    data: { intent: operation, approval_ids: approvalIds, effective_week: parameters.effective_week ?? null },
    updated_at: virtualNow,
  });

  const rules = [
    "FR-1", "FR-10", "FR-14",
    ...(channels.includes("office-orders") ? ["BR-9"] : []),
    ...(channels.includes("accounts") && amount >= ACCOUNTS_THRESHOLD ? [operation === "credit" ? "BR-8" : "BR-7"] : []),
    ...(channels.length > 1 ? ["BR-10"] : []),
    "BR-12", "BR-16", "BR-17", "SEC-4",
    ...extraRules,
  ];
  return {
    httpStatus: 200,
    rules,
    approvalIds,
    response: {
      status: "deferred",
      summary: formatSummary(
        `Approval requested in ${channels.join(" & ")} (${approvalIds.join(", ")}) for ${operation}${amount > 0 ? ` (${amount} minor units)` : ""} on ticket ${ticket.ticket_id}${mergedNote}.`,
        rules,
        secrets,
      ),
    },
  };
}

/**
 * Handles WF-6 approval.decided deliveries idempotently (FR-11, BR-10, BR-18, WF-6).
 */
export async function handleApprovalDecidedWorkflow({ delivery, session, store, secrets }) {
  const { approval_id, decision } = delivery.payload;
  const virtualNow = delivery.virtual_now;
  const matching = store.findPendingActionsByApprovalId(approval_id);

  if (matching.length === 0) {
    const rules = ["FR-11", "WF-6", "NFR-1", "NFR-4"];
    return {
      httpStatus: 200,
      rules,
      response: {
        status: "handled",
        summary: formatSummary(`Approval decision ${approval_id} (${decision}) received; no matching pending action found.`, rules, secrets),
      },
    };
  }

  // Verify authoritative approval status via teamchat_get_approval when available (FR-11).
  let effectiveDecision = decision;
  try {
    const rawApproval = await session.call("teamchat_get_approval", { approval_id });
    const normalized = normalizeApproval(rawApproval);
    if (normalized.status === "pending") {
      const rules = ["FR-11", "WF-6"];
      return {
        httpStatus: 200,
        persistDedup: false,
        rules,
        response: {
          status: "deferred",
          summary: formatSummary(`Approval ${approval_id} still reports status 'pending' via teamchat_get_approval; continuing to wait.`, rules, secrets),
        },
      };
    }
    if (normalized.status === "approved" || normalized.status === "rejected") {
      effectiveDecision = normalized.status;
    }
  } catch (err) {
    const code = String(err?.code ?? "").toLowerCase();
    if (!["not_found", "approval_not_found"].includes(code)) {
      throw err;
    }
  }

  const action = matching[0];
  if (action.state !== "waiting") {
    const rules = ["FR-11", "WF-6", "NFR-1"];
    return {
      httpStatus: 200,
      ticketId: action.ticket_id,
      orderId: action.order_id,
      rules,
      response: {
        status: "handled",
        summary: formatSummary(`Pending action ${action.action_id} is already in terminal state '${action.state}'; ignored approval ${approval_id}.`, rules, secrets),
      },
    };
  }

  const updatedStatuses = { ...action.approval_statuses, [approval_id]: effectiveDecision };
  const updatedAction = { ...action, approval_statuses: updatedStatuses, updated_at: virtualNow };
  const currentStatus = await readCurrentTicketStatus(session, store, action.ticket_id);

  // Any rejected approval cancels the action with zero mutation/payout (BR-18, AC-17).
  if (effectiveDecision === "rejected" || Object.values(updatedStatuses).includes("rejected")) {
    store.savePendingAction({ ...updatedAction, state: "cancelled" });
    await replyAndSetStatus(session, store, {
      ticketId: action.ticket_id,
      text: "Thank you for your patience. After review, we weren't able to approve this request, so no changes or payments have been made. Please let us know if you have any questions.",
      status: TICKET_STATUS.SOLVED,
      step: "approval_rejected",
      currentStatus,
      isMerged: false,
      secrets,
      updatedAt: virtualNow,
    });
    store.saveTicket({ ticket_id: action.ticket_id, action_status: "approval_rejected", updated_at: virtualNow });
    const rules = ["FR-11", "FR-14", ...(action.required_approvals.length > 1 ? ["BR-10"] : []), "BR-12", "BR-16", "BR-18", "WF-6"];
    return {
      httpStatus: 200,
      ticketId: action.ticket_id,
      orderId: action.order_id,
      rules,
      response: {
        status: "handled",
        summary: formatSummary(`Approval ${approval_id} rejected for ${action.operation} on ticket ${action.ticket_id}; no mutation or payout executed.`, rules, secrets),
      },
    };
  }

  // Wait while any sibling required approval remains pending (BR-10, AC-15).
  const stillPending = Object.entries(updatedStatuses).filter(([, s]) => s === "pending");
  if (stillPending.length > 0) {
    store.savePendingAction({ ...updatedAction, state: "waiting" });
    const rules = ["FR-11", "BR-10", "WF-6", "NFR-4"];
    return {
      httpStatus: 200,
      ticketId: action.ticket_id,
      orderId: action.order_id,
      rules,
      response: {
        status: "deferred",
        summary: formatSummary(`Recorded approval ${approval_id} for ${action.action_id}; waiting on remaining approval(s): ${stillPending.map(([id]) => id).join(", ")}.`, rules, secrets),
      },
    };
  }

  return executeApprovedAction({
    session,
    store,
    action: updatedAction,
    virtualNow,
    secrets,
    currentStatus,
  });
}
