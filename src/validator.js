import { isPlainObject, toMinorUnits } from "./normalize.js";

/**
 * Allowed platform delivery kinds (SC-1, FR-17, SEC-5, C-1).
 */
export const ALLOWED_KINDS = new Set([
  "ticket.created",
  "approval.decided",
  "refund.settled",
  "schedule.packing_report",
]);

const ISO_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200;
}

/**
 * Validates a /deliver request body before any state change or tool call (FR-17, SEC-5, C-1).
 * Returns { ok: true, delivery } or { ok: false, reason, rules }.
 */
export function validateDelivery(body) {
  if (!isPlainObject(body)) {
    return { ok: false, reason: "Malformed delivery body: expected JSON object", rules: ["SEC-5"] };
  }

  const { request_id, kind, virtual_now, payload, attempt } = body;

  if (!isNonEmptyString(request_id)) {
    return { ok: false, reason: "Malformed delivery: missing or invalid request_id", rules: ["SEC-5"] };
  }

  if (typeof kind !== "string" || !kind.trim()) {
    return { ok: false, reason: "Malformed delivery: missing or invalid kind", rules: ["SEC-5"] };
  }

  if (!ALLOWED_KINDS.has(kind)) {
    return { ok: false, reason: `Unknown delivery kind: ${kind}`, rules: ["FR-17", "SEC-5"] };
  }

  if (typeof virtual_now !== "string" || !Number.isFinite(Date.parse(virtual_now))) {
    return { ok: false, reason: "Malformed delivery: missing or invalid virtual_now timestamp", rules: ["SEC-5", "NFR-3"] };
  }

  if (!isPlainObject(payload)) {
    return { ok: false, reason: "Malformed delivery: payload must be an object", rules: ["SEC-5"] };
  }

  if (attempt !== undefined && (!Number.isInteger(attempt) || attempt < 1)) {
    return { ok: false, reason: "Malformed delivery: attempt must be a positive integer", rules: ["SEC-5"] };
  }

  const payloadError = validatePayload(kind, payload);
  if (payloadError) {
    return { ok: false, reason: payloadError, rules: ["SEC-5"] };
  }

  return {
    ok: true,
    delivery: {
      request_id: request_id.trim(),
      kind,
      virtual_now,
      payload,
      attempt: attempt ?? 1,
    },
  };
}

function validatePayload(kind, payload) {
  if (kind === "ticket.created") {
    if (!isNonEmptyString(payload.ticket_id)) {
      return "Malformed ticket.created payload: ticket_id is required";
    }
    if (payload.order_id !== undefined && payload.order_id !== null && !isNonEmptyString(payload.order_id)) {
      return "Malformed ticket.created payload: order_id must be a non-empty string when provided";
    }
    return null;
  }

  if (kind === "approval.decided") {
    if (!isNonEmptyString(payload.approval_id)) {
      return "Malformed approval.decided payload: approval_id is required";
    }
    if (payload.decision !== "approved" && payload.decision !== "rejected") {
      return "Malformed approval.decided payload: decision must be 'approved' or 'rejected'";
    }
    if (payload.amount !== undefined && payload.amount !== null) {
      const amount = toMinorUnits(payload.amount);
      if (amount === null || amount < 0) {
        return "Malformed approval.decided payload: amount must be non-negative minor units";
      }
    }
    if (payload.subject !== undefined && payload.subject !== null && !isNonEmptyString(payload.subject)) {
      return "Malformed approval.decided payload: subject must be a non-empty string when provided";
    }
    if (payload.by !== undefined && payload.by !== null && !isNonEmptyString(payload.by)) {
      return "Malformed approval.decided payload: by must be a non-empty string when provided";
    }
    return null;
  }

  if (kind === "refund.settled") {
    if (!isNonEmptyString(payload.refund_id)) {
      return "Malformed refund.settled payload: refund_id is required";
    }
    if (!isNonEmptyString(payload.order_id)) {
      return "Malformed refund.settled payload: order_id is required";
    }
    const amount = toMinorUnits(payload.amount);
    if (amount === null || amount < 0) {
      return "Malformed refund.settled payload: amount must be non-negative integer minor units";
    }
    if (!isNonEmptyString(payload.status)) {
      return "Malformed refund.settled payload: status is required";
    }
    return null;
  }

  if (kind === "schedule.packing_report") {
    if (payload.job !== undefined && payload.job !== null && payload.job !== "packing_report") {
      return "Malformed schedule.packing_report payload: job must be 'packing_report'";
    }
    if (payload.week !== undefined && payload.week !== null) {
      if (typeof payload.week !== "string" || !ISO_WEEK_RE.test(payload.week)) {
        return "Malformed schedule.packing_report payload: week must match YYYY-Www";
      }
    }
    return null;
  }

  return "Unknown delivery kind";
}
