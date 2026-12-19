import { redactText } from "./config.js";
import { validateDelivery } from "./validator.js";
import { previousIsoWeek, toDublinParts } from "./time.js";
import { OutageError } from "./tools.js";
import {
  formatSummary,
  mapOutcomeToStatus,
  readTicketContext,
  replyAndSetStatus,
  TICKET_STATUS,
} from "./context.js";

/**
 * Creates the delivery processor handling validation, replay, dedup, outage 503, and audit logging.
 */
export function createDeliveryHandler({
  store,
  worldClient,
  secrets = [],
  logger = null,
  workflowHandlers = {},
}) {
  const emitLog = (entry) => {
    if (typeof logger === "function") {
      try { logger(entry); } catch { /* ignore log sink errors */ }
    }
  };

  const recordAudit = (entry) => {
    try {
      store.appendAuditLog(entry);
    } catch {
      // Do not turn audit failure into a false success or crash; log sanitized note.
    }
    emitLog(entry);
  };

  const finalize = ({ delivery, httpStatus, response, dedupKey = null, entityId = null, ticketId = null, orderId = null, session = null, rules = [], approvalIds = [] }) => {
    store.saveProcessedRequest({
      request_id: delivery.request_id,
      kind: delivery.kind,
      virtual_now: delivery.virtual_now,
      http_status: httpStatus,
      response,
    });
    if (dedupKey) {
      store.saveEventDedup({
        dedup_key: dedupKey,
        kind: delivery.kind,
        entity_id: entityId ?? dedupKey,
        request_id: delivery.request_id,
        response,
        virtual_now: delivery.virtual_now,
      });
    }
    const trace = session ? session.getTrace() : { toolCalls: [], idempotencyKeys: [] };
    recordAudit({
      request_id: delivery.request_id,
      kind: delivery.kind,
      virtual_now: delivery.virtual_now,
      ticket_id: ticketId,
      order_id: orderId,
      tool_calls: trace.toolCalls,
      idempotency_keys: trace.idempotencyKeys,
      approval_ids: approvalIds,
      rules,
      outcome: response.status ?? String(httpStatus),
      message: response.summary ?? "",
    });
    return { httpStatus, body: response };
  };

  const replayResponse = (delivery, storedResponse, httpStatus, sourceRule, extra = {}) => {
    recordAudit({
      request_id: delivery.request_id,
      kind: delivery.kind,
      virtual_now: delivery.virtual_now,
      ticket_id: extra.ticketId ?? null,
      order_id: extra.orderId ?? null,
      tool_calls: [],
      idempotency_keys: [],
      approval_ids: extra.approvalIds ?? [],
      rules: [sourceRule],
      outcome: "replayed",
      message: storedResponse?.summary ?? "Replayed stored decision",
    });
    return { httpStatus, body: storedResponse };
  };

  async function handleRefundSettled(delivery) {
    const { refund_id, order_id, status } = delivery.payload;
    const amount = Number.parseInt(String(delivery.payload.amount), 10);
    const dedupKey = `refund.settled:${refund_id}:${String(status).toLowerCase()}`;

    const existingDedup = store.getEventDedup(dedupKey);
    if (existingDedup?.response) {
      return replayResponse(delivery, existingDedup.response, 200, "NFR-1", { orderId: order_id });
    }

    store.upsertRefundSettlement({
      refund_id,
      order_id,
      amount,
      status: String(status).toLowerCase(),
      settled_at: delivery.virtual_now,
      request_id: delivery.request_id,
      data: { refund_id, order_id, amount, status },
      updated_at: delivery.virtual_now,
    });

    const rules = ["FR-12", "WF-7", "NFR-1", "NFR-4"];
    const response = {
      status: "handled",
      summary: formatSummary(
        `Recorded refund ${refund_id} settlement (${status}, ${amount} minor units) for order ${order_id}; no extra refund or customer message sent.`,
        rules,
        secrets,
      ),
    };
    return finalize({ delivery, httpStatus: 200, response, dedupKey, entityId: refund_id, orderId: order_id, rules });
  }

  async function handleTicketCreated(delivery, session) {
    const ticketId = delivery.payload.ticket_id;
    const orderId = delivery.payload.order_id ?? null;
    const dedupKey = `ticket.created:${ticketId}`;

    const existingDedup = store.getEventDedup(dedupKey);
    if (existingDedup?.response) {
      return replayResponse(delivery, existingDedup.response, 200, "NFR-1", { ticketId, orderId });
    }

    const context = await readTicketContext(session, { ticketId, orderId });
    const resolvedOrderId = context.order?.order_id ?? orderId ?? null;
    const isMerged = Boolean(context.ticket.merged_into);
    const dublin = toDublinParts(delivery.virtual_now);

    const existingTicket = store.getTicket(ticketId);
    store.saveTicket({
      ticket_id: ticketId,
      order_id: resolvedOrderId,
      subscription_id: context.subscription?.subscription_id ?? null,
      customer: context.ticket.customer || context.order?.customer || null,
      merged_into: context.ticket.merged_into,
      status: context.ticket.status || null,
      action_status: isMerged ? "merged" : (existingTicket?.action_status ?? "intake_recorded"),
      data: { ...(existingTicket?.data ?? {}), local_date: dublin.localDate, local_time: dublin.localTime, tz: dublin.tz },
      updated_at: delivery.virtual_now,
    });

    if (typeof workflowHandlers.ticketCreated === "function") {
      const result = await workflowHandlers.ticketCreated({ delivery, session, context, store, secrets });
      return finalize({
        delivery,
        httpStatus: result.httpStatus ?? 200,
        response: result.response,
        dedupKey: result.persistDedup === false ? null : dedupKey,
        entityId: ticketId,
        ticketId,
        orderId: resolvedOrderId,
        session,
        rules: result.rules ?? [],
        approvalIds: result.approvalIds ?? [],
      });
    }

    if (isMerged) {
      const rules = ["FR-1", "BR-11", "NFR-1"];
      const response = {
        status: "handled",
        summary: formatSummary(
          `Ticket ${ticketId} is already merged into ${context.ticket.merged_into}; no reply or mutation performed.`,
          rules,
          secrets,
        ),
      };
      return finalize({ delivery, httpStatus: 200, response, dedupKey, entityId: ticketId, ticketId, orderId: resolvedOrderId, session, rules });
    }

    const targetStatus = mapOutcomeToStatus("escalated");
    const replyResult = await replyAndSetStatus(session, store, {
      ticketId,
      text: "Thanks for getting in touch with Larkspur Pantry. We have logged your request and a member of our team will review it shortly.",
      status: targetStatus,
      step: "intake",
      currentStatus: context.ticket.status || null,
      isMerged: false,
      secrets,
      updatedAt: delivery.virtual_now,
    });

    const rules = ["FR-1", "FR-14", "BR-12", "BR-16", "SEC-1", "SEC-2", "NFR-1", "NFR-3"];
    const response = {
      status: "handled",
      summary: formatSummary(
        `Read context for ticket ${ticketId}${resolvedOrderId ? ` and order ${resolvedOrderId}` : ""} at ${dublin.localDate} ${dublin.localTime} ${dublin.tz}; replied=${replyResult.replied}, status=${targetStatus}.`,
        rules,
        secrets,
      ),
    };
    return finalize({ delivery, httpStatus: 200, response, dedupKey, entityId: ticketId, ticketId, orderId: resolvedOrderId, session, rules });
  }

  async function handleApprovalDecided(delivery, session) {
    const { approval_id, decision } = delivery.payload;
    const dedupKey = `approval.decided:${approval_id}:${decision}`;
    const existingDedup = store.getEventDedup(dedupKey);
    if (existingDedup?.response) {
      return replayResponse(delivery, existingDedup.response, 200, "NFR-1", { approvalIds: [approval_id] });
    }
    if (typeof workflowHandlers.approvalDecided === "function") {
      const result = await workflowHandlers.approvalDecided({ delivery, session, store, secrets });
      return finalize({
        delivery,
        httpStatus: result.httpStatus ?? 200,
        response: result.response,
        dedupKey: result.persistDedup === false ? null : dedupKey,
        entityId: approval_id,
        ticketId: result.ticketId ?? null,
        orderId: result.orderId ?? null,
        session,
        rules: result.rules ?? [],
        approvalIds: [approval_id],
      });
    }
    const rules = ["FR-11", "NFR-1", "NFR-4"];
    const response = {
      status: "handled",
      summary: formatSummary(
        `Approval decision ${approval_id} (${decision}) received; no matching pending action exists.`,
        rules,
        secrets,
      ),
    };
    return finalize({ delivery, httpStatus: 200, response, dedupKey, entityId: approval_id, session, rules, approvalIds: [approval_id] });
  }

  async function handlePackingReport(delivery, session) {
    const targetWeek = delivery.payload.week ?? previousIsoWeek(delivery.virtual_now);
    const dedupKey = `schedule.packing_report:${targetWeek}`;
    const existingDedup = store.getEventDedup(dedupKey);
    if (existingDedup?.response) {
      return replayResponse(delivery, existingDedup.response, 200, "NFR-1");
    }
    if (typeof workflowHandlers.packingReport === "function") {
      const result = await workflowHandlers.packingReport({ delivery, session, targetWeek, store, secrets });
      return finalize({
        delivery,
        httpStatus: result.httpStatus ?? 200,
        response: result.response,
        dedupKey: result.persistDedup === false ? null : dedupKey,
        entityId: targetWeek,
        session,
        rules: result.rules ?? [],
      });
    }
    const counts = store.getPackingCountsForWeek(targetWeek);
    const rules = ["NFR-3", "C-4", "NFR-4"];
    const response = {
      status: "handled",
      summary: formatSummary(
        `Prepared packing counts for ${targetWeek} (Tuesday ${counts.Tuesday.skips}/${counts.Tuesday.pauses}/${counts.Tuesday.swaps}, Thursday ${counts.Thursday.skips}/${counts.Thursday.pauses}/${counts.Thursday.swaps}, Saturday ${counts.Saturday.skips}/${counts.Saturday.pauses}/${counts.Saturday.swaps}); report filing handler not yet attached.`,
        rules,
        secrets,
      ),
    };
    return finalize({ delivery, httpStatus: 200, response, dedupKey: null, entityId: targetWeek, session, rules });
  }

  return async function handleDelivery(rawBody) {
    const validation = validateDelivery(rawBody);
    if (!validation.ok) {
      return {
        httpStatus: 200,
        body: {
          status: "rejected",
          summary: formatSummary(validation.reason, validation.rules, secrets),
        },
      };
    }

    const { delivery } = validation;
    const processed = store.getProcessedRequest(delivery.request_id);
    if (processed?.response) {
      return replayResponse(delivery, processed.response, processed.http_status, "NFR-1");
    }

    const session = worldClient.createDeliverySession();
    try {
      if (delivery.kind === "refund.settled") {
        return await handleRefundSettled(delivery);
      }
      if (delivery.kind === "ticket.created") {
        return await handleTicketCreated(delivery, session);
      }
      if (delivery.kind === "approval.decided") {
        return await handleApprovalDecided(delivery, session);
      }
      if (delivery.kind === "schedule.packing_report") {
        return await handlePackingReport(delivery, session);
      }
      return {
        httpStatus: 200,
        body: { status: "rejected", summary: formatSummary(`Unknown delivery kind: ${delivery.kind}`, ["FR-17", "SEC-5"], secrets) },
      };
    } catch (err) {
      if (err instanceof OutageError) {
        const trace = session.getTrace();
        const safeMsg = redactText(err.message, secrets);
        recordAudit({
          request_id: delivery.request_id,
          kind: delivery.kind,
          virtual_now: delivery.virtual_now,
          ticket_id: delivery.payload?.ticket_id ?? null,
          order_id: delivery.payload?.order_id ?? null,
          tool_calls: trace.toolCalls,
          idempotency_keys: trace.idempotencyKeys,
          approval_ids: delivery.payload?.approval_id ? [delivery.payload.approval_id] : [],
          rules: ["NFR-2"],
          outcome: "outage_503",
          message: safeMsg,
        });
        return {
          httpStatus: 503,
          body: {
            error: "service_unavailable",
            summary: formatSummary(`Client service outage (${err.tool}: ${err.code}); outcome unconfirmed, please retry.`, ["NFR-2"], secrets),
          },
        };
      }
      throw err;
    }
  };
}
