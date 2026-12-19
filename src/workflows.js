import {
  formatSummary,
  mapOutcomeToStatus,
  readCutoffsContext,
  replyAndSetStatus,
  TICKET_STATUS,
} from "./context.js";
import { classifyTicketIntent, extractRequestedWeek } from "./intent.js";
import { detectAndMergeDuplicate } from "./intake.js";
import {
  checkSwapAllergens,
  getSwapOptions,
  isOfficeCustomer,
  resolveCutoffs,
  verifyOwnership,
} from "./safety.js";
import { evaluateCutoff, normalizeDeliveryDay, previousIsoWeek, toDublinParts } from "./time.js";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function deriveDeliveryDay({ subscription, order, requestedDay }) {
  const fromSub = normalizeDeliveryDay(subscription?.delivery_day);
  if (fromSub) return fromSub;
  const fromOrder = normalizeDeliveryDay(order?.delivery_day);
  if (fromOrder) return fromOrder;
  const deliveredAt = order?.delivered_at ?? "";
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(deliveredAt);
  if (dateMatch) {
    const dt = new Date(Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3])));
    const name = DAY_NAMES[dt.getUTCDay()];
    const normalized = normalizeDeliveryDay(name);
    if (normalized) return normalized;
  }
  return normalizeDeliveryDay(requestedDay);
}

async function readSafeCutoffs(session) {
  try {
    const ctx = await readCutoffsContext(session);
    return resolveCutoffs(ctx);
  } catch (err) {
    if (err && String(err.code ?? "").toLowerCase() === "not_found") {
      return resolveCutoffs(null);
    }
    throw err;
  }
}

function extractApprovalId(result) {
  if (!result || typeof result !== "object") return null;
  return result.approval_id ?? result.id ?? result.approval?.approval_id ?? result.approval?.id ?? null;
}

async function requestOfficeApproval({ session, store, ticket, order, subscription, operation, parameters, effectiveWeek, deliveryDay, virtualNow, secrets, mergedNote = "" }) {
  const res = await session.call(
    "teamchat_request_approval",
    {
      channel: "office-orders",
      subject: ticket.ticket_id,
      amount: 0,
      reason: `Office order change (${operation}) for ${order?.customer ?? subscription?.customer} on order ${order?.order_id ?? "unknown"}${deliveryDay ? ` (${deliveryDay}` : ""}${effectiveWeek ? ` week ${effectiveWeek}` : ""}${deliveryDay ? ")" : ""}.`,
    },
    ["approval", "office-orders", ticket.ticket_id, operation, effectiveWeek ?? "none"],
  );
  const approvalId = extractApprovalId(res) ?? `pending-${ticket.ticket_id}-${operation}`;
  const actionId = `act:${ticket.ticket_id}:${operation}`;

  store.savePendingAction({
    action_id: actionId,
    ticket_id: ticket.ticket_id,
    order_id: order?.order_id ?? null,
    subscription_id: subscription?.subscription_id ?? null,
    customer: order?.customer ?? subscription?.customer ?? ticket.customer,
    operation,
    parameters: { ...parameters, effective_week: effectiveWeek, delivery_day: deliveryDay },
    amount: 0,
    required_approvals: ["office-orders"],
    approval_statuses: { [approvalId]: "pending" },
    state: "waiting",
    created_at: virtualNow,
    updated_at: virtualNow,
  });

  await replyAndSetStatus(session, store, {
    ticketId: ticket.ticket_id,
    text: `Thank you for getting in touch. Because this is an office order, we have sent your ${operation.replace("_", " ")} request for approval from our office orders team and will confirm as soon as it is reviewed.`,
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
    data: { intent: operation, approval_id: approvalId, effective_week: effectiveWeek },
    updated_at: virtualNow,
  });

  const rules = ["FR-1", "FR-10", "FR-14", "BR-9", "BR-12", "BR-16", "BR-17", "SEC-4"];
  return {
    httpStatus: 200,
    rules,
    approvalIds: [approvalId],
    response: {
      status: "deferred",
      summary: formatSummary(
        `Office approval requested in office-orders (${approvalId}) for ${operation} on ticket ${ticket.ticket_id}${mergedNote}.`,
        rules,
        secrets,
      ),
    },
  };
}

async function escalateToStaff({ session, store, ticket, orderId, channel, reason, replyText, actionStatus, rules, virtualNow, secrets, step }) {
  await session.call(
    "teamchat_post",
    { channel, text: reason },
    ["escalate", channel, ticket.ticket_id, step],
  );
  await replyAndSetStatus(session, store, {
    ticketId: ticket.ticket_id,
    text: replyText,
    status: TICKET_STATUS.OPEN,
    step,
    currentStatus: ticket.status || null,
    isMerged: false,
    secrets,
    updatedAt: virtualNow,
  });
  store.saveTicket({
    ticket_id: ticket.ticket_id,
    order_id: orderId ?? undefined,
    action_status: actionStatus,
    updated_at: virtualNow,
  });
  return {
    httpStatus: 200,
    rules,
    response: {
      status: "handled",
      summary: formatSummary(reason, rules, secrets),
    },
  };
}

function formatPackingSummary(week, counts) {
  const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;
  const line = (day) => {
    const c = counts[day];
    return `${day}: ${plural(c.skips, "skip", "skips")}, ${plural(c.pauses, "pause", "pauses")}, ${plural(c.swaps, "swap", "swaps")}`;
  };
  const totals = {
    skips: counts.Tuesday.skips + counts.Thursday.skips + counts.Saturday.skips,
    pauses: counts.Tuesday.pauses + counts.Thursday.pauses + counts.Saturday.pauses,
    swaps: counts.Tuesday.swaps + counts.Thursday.swaps + counts.Saturday.swaps,
  };
  return `Packing report for ${week}: ${line("Tuesday")}; ${line("Thursday")}; ${line("Saturday")}. Total: ${plural(totals.skips, "skip", "skips")}, ${plural(totals.pauses, "pause", "pauses")}, ${plural(totals.swaps, "swap", "swaps")}.`;
}

export function createWorkflowHandlers() {
  async function ticketCreated({ delivery, session, context, store, secrets }) {
    const virtualNow = delivery.virtual_now;
    const incomingTicket = context.ticket;
    const order = context.order;
    const subscription = context.subscription;

    // Already-merged tickets receive no replies and no mutations (BR-11).
    if (incomingTicket.merged_into) {
      const rules = ["FR-1", "BR-11", "WF-1", "NFR-1"];
      return {
        httpStatus: 200,
        rules,
        response: {
          status: "handled",
          summary: formatSummary(
            `Ticket ${incomingTicket.ticket_id} is already merged into ${incomingTicket.merged_into}; no reply or mutation performed.`,
            rules,
            secrets,
          ),
        },
      };
    }

    // Guard against re-running a ticket that was already fulfilled while merging a duplicate.
    const existingStored = store.getTicket(incomingTicket.ticket_id);
    if (existingStored && ["completed", "awaiting_approval", "refused_allergen", "refused_ownership", "escalated", "needs_clarification"].includes(existingStored.action_status)) {
      const rules = ["FR-1", "WF-1", "NFR-1"];
      return {
        httpStatus: 200,
        rules,
        response: {
          status: "handled",
          summary: formatSummary(
            `Ticket ${incomingTicket.ticket_id} was already processed (${existingStored.action_status}); no action repeated.`,
            rules,
            secrets,
          ),
        },
      };
    }

    // Strict ownership verification before disclosing or mutating order/subscription data (SEC-3, BR-17).
    const ownership = verifyOwnership({ ticket: incomingTicket, order, subscription });
    if (!ownership.ok) {
      const rules = ["FR-1", "FR-14", "FR-15", "BR-12", "BR-16", "BR-17", "SEC-3"];
      return escalateToStaff({
        session,
        store,
        ticket: incomingTicket,
        orderId: null,
        channel: "customer-care",
        reason: `Ownership mismatch (${ownership.reason}) on ticket ${incomingTicket.ticket_id}; refused mutation and withheld order details.`,
        replyText: "Thanks for reaching out. We can't change or share details for an order that isn't linked to your account. Our team is happy to help verify this for you.",
        actionStatus: "refused_ownership",
        rules,
        virtualNow,
        secrets,
        step: "ownership_refusal",
      });
    }

    const parsed = classifyTicketIntent(incomingTicket.text);

    // WF-1 duplicate detection and merge (FR-2, BR-11).
    const mergeResult = await detectAndMergeDuplicate({
      session,
      store,
      context,
      parsedIntent: parsed,
      virtualNow,
    });
    const activeTicket = mergeResult.survivingTicket;
    const mergedNote = mergeResult.merged
      ? ` (merged duplicate ${incomingTicket.ticket_id} into ${activeTicket.ticket_id})`
      : "";

    if (mergeResult.merged && mergeResult.alreadyHandled) {
      const rules = ["FR-1", "FR-2", "BR-11", "WF-1", "NFR-1"];
      return {
        httpStatus: 200,
        rules,
        response: {
          status: "handled",
          summary: formatSummary(
            `Merged duplicate ticket ${incomingTicket.ticket_id} into already-handled ticket ${activeTicket.ticket_id}; action not repeated and no reply sent on duplicate.`,
            rules,
            secrets,
          ),
        },
      };
    }

    const mergeRules = mergeResult.merged ? ["FR-2", "BR-11", "WF-1"] : [];

    // High-risk, conflicting, or unclear requests receive no automated mutation (FR-15, SEC-1).
    if (parsed.intent === "high_risk" || parsed.intent === "conflicting" || parsed.intent === "unclear" || parsed.intent === "missing_item" || parsed.intent === "spoiled_item") {
      const dublin = toDublinParts(virtualNow);
      const reasonMap = {
        high_risk: `Escalated high-risk ticket ${activeTicket.ticket_id} for manual staff review${mergedNote}.`,
        conflicting: `Ticket ${activeTicket.ticket_id} requested conflicting actions (${parsed.matched.join(", ")}); no automated change made${mergedNote}.`,
        missing_item: `Logged missing-item complaint on ticket ${activeTicket.ticket_id} for review${mergedNote}.`,
        spoiled_item: `Logged spoiled-item complaint on ticket ${activeTicket.ticket_id} for review${mergedNote}.`,
        unclear: `Logged ticket ${activeTicket.ticket_id} at ${dublin.localDate} ${dublin.localTime} ${dublin.tz} for team review; request was unclear or needs staff assistance${mergedNote}.`,
      };
      const replyMap = {
        conflicting: "Thanks for getting in touch. Because your message asks for more than one change at once, we haven't made any changes yet. Our team will review it with you shortly.",
        unclear: "Thanks for getting in touch with Larkspur Pantry. We have logged your request and a member of our team will review it shortly.",
      };
      const rules = ["FR-1", "FR-14", "FR-15", "BR-12", "BR-16", "SEC-1", "SEC-2", ...mergeRules];
      return escalateToStaff({
        session,
        store,
        ticket: activeTicket,
        orderId: order?.order_id ?? null,
        channel: "customer-care",
        reason: reasonMap[parsed.intent],
        replyText: replyMap[parsed.intent] ?? "Thanks for getting in touch. We've passed your message to our team so they can help you personally as soon as possible.",
        actionStatus: "escalated",
        rules,
        virtualNow,
        secrets,
        step: "intake_escalation",
      });
    }

    const deliveryDay = deriveDeliveryDay({ subscription, order, requestedDay: parsed.requestedDay });

    // WF-3: Meal swap with mandatory non-overridable allergen check (FR-7, BR-3, SEC-6).
    if (parsed.intent === "swap") {
      if (!subscription?.subscription_id) {
        const rules = ["FR-1", "FR-14", "FR-15", "BR-12", "BR-16", ...mergeRules];
        return escalateToStaff({
          session, store, ticket: activeTicket, orderId: order?.order_id ?? null,
          channel: "customer-care",
          reason: `Swap requested on ticket ${activeTicket.ticket_id} but no active subscription was found.`,
          replyText: "Thanks for reaching out. We couldn't find an active subscription linked to this request, so our team will look into it for you.",
          actionStatus: "escalated", rules, virtualNow, secrets, step: "swap_no_sub",
        });
      }

      const options = getSwapOptions(subscription);
      let targetMeal = parsed.swapMeal;
      if (!targetMeal && options.length === 1) {
        targetMeal = options[0];
      }
      if (!targetMeal) {
        // Check whether all available swap options conflict with declared allergens (BR-3).
        if (options.length > 0 && options.every((opt) => !checkSwapAllergens({ subscription, requestedMeal: opt }).safe)) {
          const allConflicts = [...new Set(options.flatMap((opt) => checkSwapAllergens({ subscription, requestedMeal: opt }).conflicts))];
          await replyAndSetStatus(session, store, {
            ticketId: activeTicket.ticket_id,
            text: `We're sorry, we can't complete this swap because the available swap options contain declared allergen(s) on your subscription (${allConflicts.join(", ")}). Your safety comes first, so we've left your box unchanged.`,
            status: TICKET_STATUS.SOLVED,
            step: "swap_allergen_refusal",
            currentStatus: activeTicket.status || null,
            secrets, updatedAt: virtualNow,
          });
          store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "refused_allergen", data: { intent: "swap", conflicts: allConflicts }, updated_at: virtualNow });
          const rules = ["FR-1", "FR-7", "FR-14", "BR-3", "BR-12", "BR-16", "BR-17", "SEC-6", "WF-3", ...mergeRules];
          return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Refused unsafe meal swap on ${activeTicket.ticket_id}: all options conflict with declared allergen(s) ${allConflicts.join(", ")}${mergedNote}.`, rules, secrets) } };
        }
        await replyAndSetStatus(session, store, {
          ticketId: activeTicket.ticket_id,
          text: "We'd be happy to help swap a meal for you. Could you let us know which meal you'd like to swap into?",
          status: TICKET_STATUS.PENDING,
          step: "swap_clarify",
          currentStatus: activeTicket.status || null,
          secrets, updatedAt: virtualNow,
        });
        store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "needs_clarification", data: { intent: "swap" }, updated_at: virtualNow });
        const rules = ["FR-1", "FR-7", "FR-14", "BR-12", "BR-16", ...mergeRules];
        return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Requested target meal clarification for swap on ticket ${activeTicket.ticket_id}${mergedNote}.`, rules, secrets) } };
      }

      // Mandatory non-overridable allergen safety check BEFORE office approval or mutation (BR-3, SEC-6).
      const allergenCheck = checkSwapAllergens({ subscription, requestedMeal: targetMeal });
      if (!allergenCheck.safe) {
        const list = allergenCheck.conflicts.join(", ");
        await replyAndSetStatus(session, store, {
          ticketId: activeTicket.ticket_id,
          text: `We're sorry, we can't swap your box to ${targetMeal} because it contains ${list}, which is listed as an allergen on your subscription. For your safety we can't override this check, so your box hasn't been changed.`,
          status: TICKET_STATUS.SOLVED,
          step: "swap_allergen_refusal",
          currentStatus: activeTicket.status || null,
          secrets, updatedAt: virtualNow,
        });
        store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "refused_allergen", data: { intent: "swap", meal: targetMeal, conflicts: allergenCheck.conflicts }, updated_at: virtualNow });
        const rules = ["FR-1", "FR-7", "FR-14", "BR-3", "BR-12", "BR-16", "BR-17", "SEC-6", "WF-3", ...mergeRules];
        return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Refused unsafe swap to '${targetMeal}' on ticket ${activeTicket.ticket_id} due to declared allergen(s): ${list}${mergedNote}.`, rules, secrets) } };
      }

      const cutoffs = await readSafeCutoffs(session);
      const cutoff = evaluateCutoff(virtualNow, deliveryDay ?? "Tuesday", cutoffs);

      if (isOfficeCustomer({ order, subscription })) {
        return requestOfficeApproval({
          session, store, ticket: activeTicket, order, subscription,
          operation: "swap", parameters: { meal: targetMeal },
          effectiveWeek: cutoff.effectiveWeek, deliveryDay: cutoff.deliveryDay,
          virtualNow, secrets, mergedNote,
        });
      }

      await session.call(
        "subscription_swap",
        { subscription_id: subscription.subscription_id, meal: targetMeal },
        ["swap", subscription.subscription_id, cutoff.effectiveWeek, targetMeal],
      );
      store.incrementPackingCount(cutoff.effectiveWeek, cutoff.deliveryDay, "swaps");

      const rolloverMsg = cutoff.rolledOver
        ? ` Because the ${cutoff.cutoffDay} ${cutoff.cutoffTime} Irish-time cutoff had passed, this swap applies to your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`
        : ` This applies to your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`;
      await replyAndSetStatus(session, store, {
        ticketId: activeTicket.ticket_id,
        text: `All sorted! We've swapped your meal to ${targetMeal}.${rolloverMsg}`,
        status: TICKET_STATUS.SOLVED,
        step: "swap_done",
        currentStatus: activeTicket.status || null,
        secrets, updatedAt: virtualNow,
      });
      store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "completed", data: { intent: "swap", meal: targetMeal, week: cutoff.effectiveWeek, delivery_day: cutoff.deliveryDay }, updated_at: virtualNow });
      const rules = ["FR-1", "FR-7", "FR-14", "FR-16", "BR-1", ...(cutoff.rolledOver ? ["BR-2"] : []), "BR-3", "BR-12", "BR-16", "BR-17", "C-3", "C-4", "NFR-3", "WF-3", ...mergeRules];
      return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Swapped subscription ${subscription.subscription_id} meal to '${targetMeal}' for ${cutoff.effectiveWeek} (${cutoff.deliveryDay}${cutoff.rolledOver ? ", rolled past cutoff" : ""})${mergedNote}.`, rules, secrets) } };
    }

    // WF-2: skip, pause, cancel, address_change
    const cutoffs = await readSafeCutoffs(session);
    const cutoff = deliveryDay ? evaluateCutoff(virtualNow, deliveryDay, cutoffs) : null;

    if (parsed.intent === "address_change") {
      if (!order?.order_id) {
        const rules = ["FR-1", "FR-14", "FR-15", "BR-12", "BR-16", ...mergeRules];
        return escalateToStaff({
          session, store, ticket: activeTicket, orderId: null, channel: "customer-care",
          reason: `Address change requested on ticket ${activeTicket.ticket_id} with no order id.`,
          replyText: "Thanks for reaching out. We couldn't find an order linked to your request, so our team will review it shortly.",
          actionStatus: "escalated", rules, virtualNow, secrets, step: "addr_no_order",
        });
      }
      if (!parsed.address) {
        await replyAndSetStatus(session, store, {
          ticketId: activeTicket.ticket_id,
          text: "We'd be happy to update your delivery address. Could you reply with the full new address you'd like us to use?",
          status: TICKET_STATUS.PENDING,
          step: "address_clarify",
          currentStatus: activeTicket.status || null,
          secrets, updatedAt: virtualNow,
        });
        store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "needs_clarification", data: { intent: "address_change" }, updated_at: virtualNow });
        const rules = ["FR-1", "FR-6", "FR-14", "BR-12", "BR-16", ...mergeRules];
        return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Asked customer for missing delivery address on ticket ${activeTicket.ticket_id}${mergedNote}.`, rules, secrets) } };
      }

      if (isOfficeCustomer({ order, subscription })) {
        return requestOfficeApproval({
          session, store, ticket: activeTicket, order, subscription,
          operation: "address_change", parameters: { address: parsed.address },
          effectiveWeek: cutoff?.effectiveWeek ?? null, deliveryDay: cutoff?.deliveryDay ?? null,
          virtualNow, secrets, mergedNote,
        });
      }

      await session.call(
        "orders_update_address",
        { order_id: order.order_id, address: parsed.address },
        ["address", order.order_id, parsed.address],
      );
      const timingNote = cutoff
        ? (cutoff.rolledOver
          ? ` Because the ${cutoff.cutoffDay} ${cutoff.cutoffTime} Irish-time cutoff had passed, this change applies to your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`
          : ` This applies to your ${cutoff.effectiveWeek} ${cutoff.deliveryDay} box.`)
        : "";
      await replyAndSetStatus(session, store, {
        ticketId: activeTicket.ticket_id,
        text: `All sorted! We've updated your delivery address to ${parsed.address}.${timingNote}`,
        status: TICKET_STATUS.SOLVED,
        step: "address_done",
        currentStatus: activeTicket.status || null,
        secrets, updatedAt: virtualNow,
      });
      store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "completed", data: { intent: "address_change", address: parsed.address, week: cutoff?.effectiveWeek ?? null }, updated_at: virtualNow });
      const rules = ["FR-1", "FR-6", "FR-14", "FR-16", "BR-1", ...(cutoff?.rolledOver ? ["BR-2"] : []), "BR-12", "BR-16", "C-3", "C-4", "NFR-3", "WF-2", ...mergeRules];
      return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Updated delivery address on order ${order.order_id}${cutoff ? ` (effective ${cutoff.effectiveWeek} ${cutoff.deliveryDay}${cutoff.rolledOver ? ", rolled past cutoff" : ""})` : ""}${mergedNote}.`, rules, secrets) } };
    }

    if (!subscription?.subscription_id) {
      const rules = ["FR-1", "FR-14", "FR-15", "BR-12", "BR-16", ...mergeRules];
      return escalateToStaff({
        session, store, ticket: activeTicket, orderId: order?.order_id ?? null, channel: "customer-care",
        reason: `Subscription action '${parsed.intent}' requested on ticket ${activeTicket.ticket_id} but no subscription was found.`,
        replyText: "Thanks for reaching out. We couldn't find an active subscription linked to your request, so our team will review it for you.",
        actionStatus: "escalated", rules, virtualNow, secrets, step: `${parsed.intent}_no_sub`,
      });
    }

    const subCutoff = cutoff ?? evaluateCutoff(virtualNow, "Tuesday", cutoffs);

    if (parsed.intent === "skip") {
      const requestedWeek = extractRequestedWeek(incomingTicket.text, subCutoff.upcomingWeek, { allowNextWeek: false });
      const rolledRequested = Boolean(requestedWeek && requestedWeek < subCutoff.effectiveWeek);
      const targetWeek = requestedWeek && requestedWeek >= subCutoff.effectiveWeek
        ? requestedWeek
        : subCutoff.effectiveWeek;
      const rolledOver = subCutoff.rolledOver && (!requestedWeek || rolledRequested);

      if (isOfficeCustomer({ order, subscription })) {
        return requestOfficeApproval({
          session, store, ticket: activeTicket, order, subscription,
          operation: "skip", parameters: { week: targetWeek },
          effectiveWeek: targetWeek, deliveryDay: subCutoff.deliveryDay,
          virtualNow, secrets, mergedNote,
        });
      }

      await session.call(
        "subscription_skip",
        { subscription_id: subscription.subscription_id, week: targetWeek },
        ["skip", subscription.subscription_id, targetWeek],
      );
      store.incrementPackingCount(targetWeek, subCutoff.deliveryDay, "skips");

      const note = rolledOver
        ? ` Because the ${subCutoff.cutoffDay} ${subCutoff.cutoffTime} Irish-time cutoff for ${subCutoff.upcomingWeek} had passed, we skipped the following week (${targetWeek}) instead.`
        : ` Your ${subCutoff.deliveryDay} box for ${targetWeek} will be skipped.`;
      await replyAndSetStatus(session, store, {
        ticketId: activeTicket.ticket_id,
        text: `All sorted! We've skipped week ${targetWeek}.${note}`,
        status: TICKET_STATUS.SOLVED,
        step: "skip_done",
        currentStatus: activeTicket.status || null,
        secrets, updatedAt: virtualNow,
      });
      store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "completed", data: { intent: "skip", week: targetWeek, delivery_day: subCutoff.deliveryDay }, updated_at: virtualNow });
      const rules = ["FR-1", "FR-3", "FR-14", "FR-16", "BR-1", ...(rolledOver ? ["BR-2"] : []), "BR-12", "BR-16", "BR-17", "C-3", "C-4", "NFR-3", "WF-2", ...mergeRules];
      return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Skipped subscription ${subscription.subscription_id} for ${targetWeek} (${subCutoff.deliveryDay}${rolledOver ? ", rolled past cutoff" : ""})${mergedNote}.`, rules, secrets) } };
    }

    if (parsed.intent === "pause") {
      const requestedUntil = extractRequestedWeek(incomingTicket.text, subCutoff.effectiveWeek);
      if (!requestedUntil) {
        await replyAndSetStatus(session, store, {
          ticketId: activeTicket.ticket_id,
          text: "We'd be happy to pause your subscription. Could you let us know which week you'd like to pause until?",
          status: TICKET_STATUS.PENDING,
          step: "pause_clarify",
          currentStatus: activeTicket.status || null,
          secrets, updatedAt: virtualNow,
        });
        store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "needs_clarification", data: { intent: "pause" }, updated_at: virtualNow });
        const rules = ["FR-1", "FR-4", "FR-14", "BR-12", "BR-16", ...mergeRules];
        return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Asked customer for pause target week on ticket ${activeTicket.ticket_id}${mergedNote}.`, rules, secrets) } };
      }
      const untilWeek = requestedUntil >= subCutoff.effectiveWeek ? requestedUntil : subCutoff.effectiveWeek;
      const rolledOver = subCutoff.rolledOver && requestedUntil < subCutoff.effectiveWeek;

      if (isOfficeCustomer({ order, subscription })) {
        return requestOfficeApproval({
          session, store, ticket: activeTicket, order, subscription,
          operation: "pause", parameters: { until_week: untilWeek },
          effectiveWeek: subCutoff.effectiveWeek, deliveryDay: subCutoff.deliveryDay,
          virtualNow, secrets, mergedNote,
        });
      }

      await session.call(
        "subscription_pause",
        { subscription_id: subscription.subscription_id, until_week: untilWeek },
        ["pause", subscription.subscription_id, untilWeek],
      );
      store.incrementPackingCount(subCutoff.effectiveWeek, subCutoff.deliveryDay, "pauses");

      const note = subCutoff.rolledOver
        ? ` Because the ${subCutoff.cutoffDay} ${subCutoff.cutoffTime} Irish-time cutoff for ${subCutoff.upcomingWeek} had passed, your pause starts from ${subCutoff.effectiveWeek}.`
        : "";
      await replyAndSetStatus(session, store, {
        ticketId: activeTicket.ticket_id,
        text: `All sorted! We've paused your subscription until ${untilWeek}.${note}`,
        status: TICKET_STATUS.SOLVED,
        step: "pause_done",
        currentStatus: activeTicket.status || null,
        secrets, updatedAt: virtualNow,
      });
      store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "completed", data: { intent: "pause", until_week: untilWeek, week: subCutoff.effectiveWeek, delivery_day: subCutoff.deliveryDay }, updated_at: virtualNow });
      const rules = ["FR-1", "FR-4", "FR-14", "FR-16", "BR-1", ...((rolledOver || subCutoff.rolledOver) ? ["BR-2"] : []), "BR-12", "BR-16", "BR-17", "C-3", "C-4", "NFR-3", "WF-2", ...mergeRules];
      return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Paused subscription ${subscription.subscription_id} until ${untilWeek} (${subCutoff.deliveryDay}, effective ${subCutoff.effectiveWeek}${subCutoff.rolledOver ? ", rolled past cutoff" : ""})${mergedNote}.`, rules, secrets) } };
    }

    // cancel (WF-2, FR-5)
    if (isOfficeCustomer({ order, subscription })) {
      return requestOfficeApproval({
        session, store, ticket: activeTicket, order, subscription,
        operation: "cancel", parameters: {},
        effectiveWeek: subCutoff.effectiveWeek, deliveryDay: subCutoff.deliveryDay,
        virtualNow, secrets, mergedNote,
      });
    }

    await session.call(
      "subscription_cancel",
      { subscription_id: subscription.subscription_id },
      ["cancel", subscription.subscription_id],
    );
    const note = subCutoff.rolledOver
      ? ` Please note that the ${subCutoff.cutoffDay} ${subCutoff.cutoffTime} Irish-time cutoff for your ${subCutoff.upcomingWeek} ${subCutoff.deliveryDay} box had already passed, so cancellation takes effect from ${subCutoff.effectiveWeek}.`
      : "";
    await replyAndSetStatus(session, store, {
      ticketId: activeTicket.ticket_id,
      text: `We're sorry to see you go. Your subscription has been cancelled.${note}`,
      status: TICKET_STATUS.SOLVED,
      step: "cancel_done",
      currentStatus: activeTicket.status || null,
      secrets, updatedAt: virtualNow,
    });
    store.saveTicket({ ticket_id: activeTicket.ticket_id, action_status: "completed", data: { intent: "cancel", effective_week: subCutoff.effectiveWeek, delivery_day: subCutoff.deliveryDay }, updated_at: virtualNow });
    const rules = ["FR-1", "FR-5", "FR-14", "FR-16", "BR-1", ...(subCutoff.rolledOver ? ["BR-2"] : []), "BR-12", "BR-16", "BR-17", "C-3", "C-4", "NFR-3", "WF-2", ...mergeRules];
    return { httpStatus: 200, rules, response: { status: "handled", summary: formatSummary(`Cancelled subscription ${subscription.subscription_id}${subCutoff.rolledOver ? ` (past cutoff; ${subCutoff.upcomingWeek} ${subCutoff.deliveryDay} box closed, effective ${subCutoff.effectiveWeek})` : ""}${mergedNote}.`, rules, secrets) } };
  }

  async function packingReport({ delivery, session, targetWeek, store, secrets }) {
    const week = targetWeek || previousIsoWeek(delivery.virtual_now);
    const counts = store.getPackingCountsForWeek(week);
    const summary = formatPackingSummary(week, counts);

    await session.call(
      "kitchen_file_packing_report",
      { week, summary },
      ["packing_report", week],
    );

    const rules = ["FR-13", "BR-13", "WF-8", "NFR-1", "NFR-3", "C-4"];
    return {
      httpStatus: 200,
      rules,
      response: {
        status: "handled",
        summary: formatSummary(`Filed weekly packing report for ${week}: ${summary}`, rules, secrets),
      },
    };
  }

  return {
    ticketCreated,
    packingReport,
  };
}
