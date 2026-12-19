import { normalizeTicket } from "./normalize.js";
import { classifyTicketIntent } from "./intent.js";

const OPTIONAL_NOT_FOUND_CODES = new Set([
  "not_found",
  "ticket_not_found",
]);

const ALREADY_HANDLED_STATES = new Set([
  "completed",
  "awaiting_approval",
  "awaiting_photo",
  "approval_rejected",
  "refused_allergen",
  "refused_ownership",
  "escalated",
  "needs_clarification",
]);

const INTENT_FAMILY = Object.freeze({
  missing_item: "refund",
  refund_request: "refund",
  refund: "refund",
  spoiled_item: "credit",
  credit_request: "credit",
  credit: "credit",
  skip: "skip",
  pause: "pause",
  cancel: "cancel",
  address_change: "address_change",
  swap: "swap",
});

const FOLLOW_UP_RE = /\b(same\s+(?:ticket|box|order|issue|request)|earlier\s+ticket|previous\s+ticket|other\s+ticket|duplicate|follow(?:ing)?[\s-]?up|still\s+waiting|any\s+update|checking\s+in\s+again|sending\s+again|asked\s+already)\b/i;

function extractNumericSuffix(ticketId) {
  const m = /(\d+)$/.exec(String(ticketId ?? ""));
  return m ? Number.parseInt(m[1], 10) : null;
}

function parseTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compares two tickets to determine whether `candidate` is strictly earlier than `current`.
 */
function isEarlierTicket(candidate, current, candidateStored) {
  if (candidateStored && ALREADY_HANDLED_STATES.has(candidateStored.action_status)) {
    return true;
  }
  const candTs = parseTimestamp(
    candidate.raw?.created_at ?? candidate.raw?.createdAt ?? candidate.raw?.created ?? candidate.raw?.timestamp ?? candidate.raw?.opened_at ?? candidate.raw?.submitted_at ?? candidateStored?.updated_at,
  );
  const currTs = parseTimestamp(
    current.raw?.created_at ?? current.raw?.createdAt ?? current.raw?.created ?? current.raw?.timestamp ?? current.raw?.opened_at ?? current.raw?.submitted_at,
  );
  if (candTs !== null && currTs !== null && candTs !== currTs) {
    return candTs < currTs;
  }
  const candNum = extractNumericSuffix(candidate.ticket_id);
  const currNum = extractNumericSuffix(current.ticket_id);
  if (candNum !== null && currNum !== null && candNum !== currNum) {
    return candNum < currNum;
  }
  return String(candidate.ticket_id).localeCompare(String(current.ticket_id)) < 0;
}

async function fetchCandidateTicket(session, ticketId) {
  try {
    const raw = await session.call("helpdesk_get_ticket", { ticket_id: ticketId });
    const ticket = normalizeTicket(raw);
    if (!ticket.ticket_id) ticket.ticket_id = ticketId;
    return ticket;
  } catch (err) {
    if (err && OPTIONAL_NOT_FOUND_CODES.has(String(err.code ?? "").toLowerCase())) {
      return null;
    }
    throw err;
  }
}

async function resolveRootTicket(session, candidate) {
  let current = candidate;
  const visited = new Set([current.ticket_id]);
  while (current?.merged_into && !visited.has(current.merged_into)) {
    visited.add(current.merged_into);
    const parent = await fetchCandidateTicket(session, current.merged_into);
    if (!parent) break;
    current = parent;
  }
  return current;
}

function sameIntentForDedup(candidateIntent, currentIntent, currentText = "") {
  if (!candidateIntent || !currentIntent) return false;
  if (currentIntent === "high_risk" || candidateIntent === "high_risk") return false;
  const candFamily = INTENT_FAMILY[candidateIntent] ?? null;
  const currFamily = INTENT_FAMILY[currentIntent] ?? null;
  if (candFamily && currFamily && candFamily === currFamily) return true;
  if (currentIntent === "unclear" && candFamily && FOLLOW_UP_RE.test(String(currentText ?? ""))) return true;
  if (candidateIntent === "unclear" || currentIntent === "unclear") return false;
  return candidateIntent === currentIntent;
}

/**
 * WF-1 duplicate detection and merge helper (FR-2, BR-11, SEC-3).
 * Merges a newer duplicate ticket into the surviving first ticket when customer, order, and issue match.
 * Never merges across customers and never calls helpdesk_reply on a merged ticket.
 */
export async function detectAndMergeDuplicate({
  session,
  store,
  context,
  parsedIntent,
  virtualNow,
}) {
  const current = context.ticket;
  const orderId = context.order?.order_id ?? current.order_id ?? null;
  if (!current.customer || !orderId || !parsedIntent?.intent) {
    return { merged: false, survivingTicket: current, alreadyHandled: false };
  }
  if (parsedIntent.intent === "unclear" && !FOLLOW_UP_RE.test(String(current.text ?? ""))) {
    return { merged: false, survivingTicket: current, alreadyHandled: false };
  }

  const relatedIds = (context.relatedTicketIds ?? []).filter((id) => id && id !== current.ticket_id);
  if (relatedIds.length === 0) {
    return { merged: false, survivingTicket: current, alreadyHandled: false };
  }

  let earlierTarget = null;
  let earlierStored = null;

  for (const relId of relatedIds) {
    const rawCandidate = await fetchCandidateTicket(session, relId);
    if (!rawCandidate) continue;
    const candidate = rawCandidate.merged_into
      ? await resolveRootTicket(session, rawCandidate)
      : rawCandidate;
    if (!candidate || candidate.ticket_id === current.ticket_id) continue;

    // Strict ownership boundary: never merge tickets belonging to different customers (SEC-3).
    if (candidate.customer !== current.customer) continue;

    // Must concern the same order/box.
    const candOrderId = candidate.order_id || store.getTicket(candidate.ticket_id)?.order_id || null;
    if (candOrderId !== orderId) continue;

    const candStored = store.getTicket(candidate.ticket_id);
    const candIntent = candStored?.data?.intent ?? classifyTicketIntent(candidate.text).intent;
    if (!sameIntentForDedup(candIntent, parsedIntent.intent, current.text)) continue;

    if (!isEarlierTicket(candidate, current, candStored)) continue;

    if (!earlierTarget || isEarlierTicket(candidate, earlierTarget, candStored)) {
      earlierTarget = candidate;
      earlierStored = candStored;
    }
  }

  if (!earlierTarget) {
    return { merged: false, survivingTicket: current, alreadyHandled: false };
  }

  // Execute merge: duplicate is closed and takes no more replies (BR-11).
  await session.call(
    "helpdesk_merge",
    { ticket_id: current.ticket_id, into_ticket_id: earlierTarget.ticket_id },
    ["merge", earlierTarget.ticket_id, current.ticket_id],
  );

  store.saveTicket({
    ticket_id: current.ticket_id,
    order_id: orderId,
    subscription_id: context.subscription?.subscription_id ?? null,
    customer: current.customer,
    merged_into: earlierTarget.ticket_id,
    status: "closed",
    action_status: "merged",
    data: { intent: parsedIntent.intent, merged_into: earlierTarget.ticket_id },
    updated_at: virtualNow,
  });

  const alreadyHandled = Boolean(
    (earlierStored && ALREADY_HANDLED_STATES.has(earlierStored.action_status)) ||
    earlierTarget.reply_count > 0 ||
    earlierTarget.status === "solved",
  );

  return {
    merged: true,
    survivingTicket: earlierTarget,
    alreadyHandled,
  };
}
