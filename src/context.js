import { redactText } from "./config.js";
import {
  normalizeTicket,
  normalizeOrder,
  normalizeSubscription,
  normalizePayment,
  normalizeSearchIds,
  normalizeCutoffs,
  normalizePolicyList,
  normalizePolicyPage,
} from "./normalize.js";

export const REPLY_SIGNATURE = "The Larkspur Pantry team";

export const TICKET_STATUS = Object.freeze({
  SOLVED: "solved",
  PENDING: "pending",
  OPEN: "open",
  CLOSED: "closed",
});

const OUTCOME_STATUS_MAP = Object.freeze({
  resolved: TICKET_STATUS.SOLVED,
  completed: TICKET_STATUS.SOLVED,
  declined: TICKET_STATUS.SOLVED,
  refused: TICKET_STATUS.SOLVED,
  approval_rejected: TICKET_STATUS.SOLVED,
  awaiting_approval: TICKET_STATUS.PENDING,
  awaiting_photo: TICKET_STATUS.PENDING,
  pending: TICKET_STATUS.PENDING,
  escalated: TICKET_STATUS.OPEN,
  open: TICKET_STATUS.OPEN,
  merged: TICKET_STATUS.CLOSED,
  closed: TICKET_STATUS.CLOSED,
});

/**
 * Maps a decision outcome to the helpdesk status (BR-16).
 */
export function mapOutcomeToStatus(outcome) {
  return OUTCOME_STATUS_MAP[outcome] ?? TICKET_STATUS.OPEN;
}

/**
 * Formats a short, warm customer reply signed 'The Larkspur Pantry team' (FR-14, BR-12).
 * Scrubs any runtime secrets before returning (SEC-2).
 */
export function formatReply(body, secrets = []) {
  const safeBody = redactText(String(body ?? "").trim(), secrets)
    .replace(/\s*The Larkspur Pantry team\.?\s*$/i, "")
    .trim();
  const text = safeBody
    ? `${safeBody}\n\n${REPLY_SIGNATURE}`
    : `Thank you for getting in touch with us.\n\n${REPLY_SIGNATURE}`;
  return text.length > 2000 ? `${text.slice(0, 1960).trim()}\n\n${REPLY_SIGNATURE}` : text;
}

/**
 * Formats a delivery summary <= 2000 characters citing the applied mold rules.
 */
export function formatSummary(message, rules = [], secrets = []) {
  const uniqueRules = [...new Set(rules.filter(Boolean))];
  const suffix = uniqueRules.length > 0 ? ` [${uniqueRules.join(", ")}]` : "";
  const cleanMsg = redactText(String(message ?? "").trim(), secrets);
  const maxBody = 2000 - suffix.length;
  const body = cleanMsg.length > maxBody ? cleanMsg.slice(0, Math.max(0, maxBody)) : cleanMsg;
  return `${body}${suffix}`;
}

/**
 * Sends a customer reply and updates ticket status safely (FR-14, BR-11, BR-12, BR-16).
 * Never replies on a merged ticket and never sets a status the ticket already has.
 */
export async function replyAndSetStatus(session, store, {
  ticketId,
  text,
  status,
  step = "reply",
  currentStatus = null,
  isMerged = false,
  secrets = [],
  updatedAt = "",
}) {
  let replied = false;
  if (!isMerged && text) {
    const formatted = formatReply(text, secrets);
    await session.call("helpdesk_reply", { ticket_id: ticketId, text: formatted }, ["reply", ticketId, step]);
    replied = true;
  }

  let statusUpdated = false;
  const targetStatus = status && Object.values(TICKET_STATUS).includes(status) ? status : null;
  if (targetStatus && targetStatus !== currentStatus) {
    await session.call("helpdesk_set_status", { ticket_id: ticketId, status: targetStatus }, ["status", ticketId, step, targetStatus]);
    statusUpdated = true;
  }

  if (store && ticketId) {
    store.saveTicket({
      ticket_id: ticketId,
      status: targetStatus ?? currentStatus ?? undefined,
      last_reply_step: replied ? step : undefined,
      updated_at: updatedAt || undefined,
    });
  }

  return { replied, statusUpdated, status: targetStatus ?? currentStatus };
}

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
    if (err && OPTIONAL_NOT_FOUND_CODES.has(String(err.code ?? "").toLowerCase())) {
      return null;
    }
    throw err;
  }
}

/**
 * Reads ticket, order, related tickets, customer orders, subscription, and payment context (FR-1).
 * Outage errors always propagate so /deliver returns HTTP 503; missing optional records return null.
 */
export async function readTicketContext(session, { ticketId, orderId = null }) {
  const rawTicket = await session.call("helpdesk_get_ticket", { ticket_id: ticketId });
  const ticket = normalizeTicket(rawTicket);
  if (!ticket.ticket_id) ticket.ticket_id = ticketId;

  let resolvedOrderId = orderId || ticket.order_id || null;
  let order = null;
  if (resolvedOrderId) {
    const rawOrder = await callOptional(session, "orders_get", { order_id: resolvedOrderId });
    if (rawOrder) {
      order = normalizeOrder(rawOrder);
      if (!order.order_id) order.order_id = resolvedOrderId;
    }
  }

  const relatedTicketIds = new Set();
  if (resolvedOrderId) {
    const rawSearch = await callOptional(session, "helpdesk_search", { query: resolvedOrderId });
    for (const id of normalizeSearchIds(rawSearch)) relatedTicketIds.add(id);
  }
  if (ticket.customer) {
    const rawSearch = await callOptional(session, "helpdesk_search", { query: ticket.customer });
    for (const id of normalizeSearchIds(rawSearch)) relatedTicketIds.add(id);
  }

  let customerOrderIds = [];
  if (ticket.customer) {
    const rawOrders = await callOptional(session, "orders_search", { customer: ticket.customer });
    customerOrderIds = normalizeSearchIds(rawOrders, ["order_ids", "ids", "orders", "results", "matches", "items", "data"]);
  }

  // If no order_id was provided on the delivery or ticket, resolve only when the customer has a single unambiguous order.
  if (!order && !resolvedOrderId && customerOrderIds.length === 1) {
    resolvedOrderId = customerOrderIds[0];
    const rawOrder = await callOptional(session, "orders_get", { order_id: resolvedOrderId });
    if (rawOrder) {
      order = normalizeOrder(rawOrder);
      if (!order.order_id) order.order_id = resolvedOrderId;
    }
    const rawSearch = await callOptional(session, "helpdesk_search", { query: resolvedOrderId });
    for (const id of normalizeSearchIds(rawSearch)) relatedTicketIds.add(id);
  }

  const subscriptionId = ticket.subscription_id || order?.subscription_id || null;
  let subscription = null;
  if (subscriptionId) {
    const rawSub = await callOptional(session, "orders_get_subscription", { subscription_id: subscriptionId });
    if (rawSub) {
      subscription = normalizeSubscription(rawSub);
      if (!subscription.subscription_id) subscription.subscription_id = subscriptionId;
    }
  }

  let payment = null;
  if (resolvedOrderId) {
    const rawPay = await callOptional(session, "payments_get", { order_id: resolvedOrderId });
    if (rawPay) {
      payment = normalizePayment(rawPay);
      if (!payment.order_id) payment.order_id = resolvedOrderId;
    }
  }

  return {
    ticket,
    order,
    payment,
    subscription,
    relatedTicketIds: [...relatedTicketIds],
    customerOrderIds,
  };
}

/**
 * Reads kitchen cutoffs as reference data (FR-16).
 */
export async function readCutoffsContext(session) {
  const raw = await session.call("kitchen_get_cutoffs", {});
  return normalizeCutoffs(raw);
}

/**
 * Reads public policy list and optional page as reference data (FR-16).
 * Confirmed staff rules always override outdated policy pages (C-3).
 */
export async function readPoliciesContext(session, pageId = null) {
  const rawList = await session.call("policy_list", {});
  const pages = normalizePolicyList(rawList);
  const page = pageId ? normalizePolicyPage(await session.call("policy_read", { page_id: pageId })) : null;
  return { pages, page };
}
