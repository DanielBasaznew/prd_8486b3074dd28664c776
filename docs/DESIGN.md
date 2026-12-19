# Design (mold revision 1)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Backend service for Larkspur Pantry Box Desk exposing POST /deliver (vdh.product/1) on 127.0.0.1 with no frontend and no self-managed webhook authentication. Processes customer tickets, approval decisions, refund settlements, and weekly Monday 09:00 Irish-time packing reports exclusively through the 23 documented client tools, enforcing Irish-time packing cutoffs, allergen safety, photo-gated store credits, remaining-balance checks, minor-unit approval gates (#office-orders and #accounts), duplicate ticket merging, end-to-end idempotency, outage HTTP 503 retry semantics, and prompt-injection/ownership guards backed by durable state.

## Delivery kinds
- `ticket.created`: Receive a new customer ticket ({ticket_id, order_id}), read full context via helpdesk/orders/payments tools, deduplicate/merge duplicates, execute eligible changes/refunds/credits, request approvals, request missing photos, or escalate high-risk/unhandled cases. (SC-1, SC-2, SC-3, SC-4, FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-8, FR-9, FR-10, FR-14, FR-15)
- `approval.decided`: Process an approval decision ({approval_id, subject, amount, decision, by}) idempotently, wait if additional approvals for the same action remain pending, execute the gated action once when all required approvals are approved, or decline cleanly without mutating orders/payments if any approval is rejected. (SC-1, SC-4, FR-11, BR-10, BR-18, WF-6)
- `refund.settled`: Record refund settlement ({refund_id, order_id, amount, status}) idempotently against the order and refund ledger without issuing another refund or duplicating customer notifications. (SC-1, FR-12, WF-7)
- `schedule.packing_report`: Compute and file the previous ISO week's packing report (skips, pauses, and swaps grouped by Tuesday, Thursday, Saturday) via kitchen_file_packing_report every Monday 09:00 Irish time. (SC-1, SC-5, FR-13, BR-13, WF-8)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_merge`
- `helpdesk_reply`
- `helpdesk_search`
- `helpdesk_set_status`
- `kitchen_file_packing_report`
- `kitchen_get_cutoffs`
- `orders_get`
- `orders_get_subscription`
- `orders_search`
- `orders_update_address`
- `payments_get`
- `payments_issue_credit`
- `payments_refund`
- `policy_list`
- `policy_read`
- `subscription_cancel`
- `subscription_pause`
- `subscription_skip`
- `subscription_swap`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- NFR-3, C-4, A-2: Parse delivery virtual_now as the sole clock (never host wall-clock time) and convert to Europe/Dublin to compute local weekday, local HH:MM time, and ISO week (YYYY-Www).
- BR-1, BR-2, FR-3, FR-4, FR-5, FR-6, FR-7, C-3: Compute packing cutoffs in Europe/Dublin as Tuesday->Sunday 18:00, Thursday->Tuesday 18:00, and Saturday->Thursday 18:00 (cross-checked against kitchen_get_cutoffs, ignoring the outdated 48-hour 'Changing your box' policy page). If local virtual_now >= cutoff timestamp for the upcoming delivery day, roll the target week forward by 1 ISO week (or note the already-closed box on cancel).
- FR-13, BR-13, WF-8, A-4: Determine target report week from payload.week (YYYY-Www) or derive the previous ISO week from virtual_now in Europe/Dublin, then aggregate persisted counts of completed skips, pauses, and swaps for Tuesday, Thursday, and Saturday into the kitchen_file_packing_report summary.
- BR-3, FR-7, SEC-6, WF-3: Normalize declared allergens from orders_get_subscription.allergens and compare case-insensitively against candidate swap meal allergen data before calling subscription_swap; refuse any conflicting swap unconditionally regardless of customer insistence.
- SEC-3, BR-17, WF-2, WF-3: Verify exact customer ownership match between helpdesk_get_ticket.customer and orders_get.customer (and orders_get_subscription.customer when relevant) before mutating or refunding any order/subscription or disclosing order details.
- FR-8, FR-9, BR-4, BR-5, BR-6, A-3: Route missing-item claims to card refund (payments_refund) and spoiled-item claims to store credit (payments_issue_credit, never cash) only when photo evidence is present on the ticket; if no photo is present, move no money, request a photo, and set ticket status to pending.
- BR-14, BR-19, FR-8, FR-9, A-1, SEC-4: Perform all money math in integer EUR minor units (€300.00 = 30000). Require an unambiguous meal price from authoritative order/ticket facts (otherwise escalate to #accounts without guessing). Check payments_get.remaining >= amount before calling payments_refund or payments_issue_credit; treat exceeds_remaining as non-retryable and escalate to #accounts.
- BR-15, FR-15, WF-4: Block automatic card refunds when orders_get.final_sale or orders_get.gift_card is true; escalate to #accounts, set status to open, and send a holding reply.
- BR-7, BR-8, BR-9, BR-10, FR-10, SEC-4, A-5: Compute required approvals exclusively from authoritative tool responses: require #office-orders approval whenever orders_get.customer starts with 'office-' for any mutation, refund, or credit; require #accounts approval whenever refund amount >= 30000 minor units (and conservatively store credit amount >= 30000 minor units). Require both approvals when both conditions hold.
- FR-11, BR-18, WF-6: Track each required approval_id for a pending action. On any decision='rejected', mark the action cancelled, perform no mutation/payout, reply politely, and set ticket status to solved. On decision='approved', wait while any sibling approval remains pending; once all required approvals are approved, re-check guards (balance, allergens, cutoffs) and execute once.
- FR-2, BR-11, WF-1: Search existing tickets by order_id and customer via helpdesk_search and inspect via helpdesk_get_ticket; if an earlier active ticket exists for the same box/order and issue, merge the newer duplicate into the surviving first ticket with helpdesk_merge, perform the action once, and never call helpdesk_reply on the merged ticket.
- NFR-1, WF-1, WF-2, WF-3, WF-4, WF-5, WF-6, WF-8: Derive deterministic idempotency_key values from logical domain identity (operation, entity id, target week/amount/ticket) for every state-changing tool call so retries and re-deliveries cannot duplicate side effects.
- FR-14, BR-12, BR-16, BR-18: Map ticket outcomes to status values: solved (completed, cleanly declined, or approval rejected), pending (awaiting approval or spoiled-item photo), open (escalated to staff), and closed (merged duplicate via helpdesk_merge). Ensure every customer reply is short, warm, and ends with 'The Larkspur Pantry team'.
- FR-17, SEC-5, C-1: Validate delivery kind against the four allowed kinds (ticket.created, approval.decided, refund.settled, schedule.packing_report) and validate required payload fields before any state change or tool call; return rejected for unknown kinds or malformed payloads.

## State
- processed_requests: map of request_id -> stored response body/status for exact replay on repeated request_id (NFR-1, NFR-4).
- event_dedup: durable deduplication keys for processed ticket_ids, (approval_id, decision), (refund_id, status), and filed packing report weeks to prevent duplicate actions under new request_ids (NFR-1, NFR-4, WF-1, WF-6, WF-7, WF-8).
- tickets: map of ticket_id -> {order_id, subscription_id, customer, merged_into, status, action_status, last_reply_step} to track duplicate merges and prevent replying to merged tickets (FR-2, BR-11, BR-16).
- pending_actions: map of action_id -> {ticket_id, order_id, subscription_id, customer, operation, parameters, amount, required_approvals, approval_statuses, state} supporting multi-approval gates across restarts (FR-10, FR-11, BR-10, NFR-4).
- refund_ledger: map of refund_id -> {order_id, amount, status, settled_at} recording issued refunds and refund.settled events idempotently (FR-12, WF-7, NFR-4).
- packing_counts: map of (iso_week, delivery_day) -> {skips, pauses, swaps} aggregated by Tuesday, Thursday, and Saturday for Monday 09:00 packing reports (FR-13, BR-13, WF-8, NFR-4).
- audit_log: append-only structured records of request_id, kind, virtual_now, ticket_id/order_id, tool calls, idempotency_keys, approval_ids, and outcomes without secrets or tokens (NFR-5, SEC-2).

## Decisions
- Accept only the four explicit delivery kinds (ticket.created, approval.decided, refund.settled, schedule.packing_report) and return rejected with zero side effects for any other kind or malformed payload. — because Matches the platform delivery protocol and keeps unknown-event handling safe and deterministic. (SC-1, FR-17, C-1, SEC-5)
- Use deterministic idempotency_key values on every mutating tool call and persist processed_requests plus event_dedup durably before returning final responses. — because Guarantees exact replay for repeated request_ids and at-most-once business actions when events are re-delivered under new request_ids or after restarts. (NFR-1, NFR-4, FR-2, FR-11, FR-12, FR-13)
- Return HTTP 503 without persisting a final answer or sending any completion reply when a client service keeps failing or a mutating call outcome remains unknown after short retries with the same idempotency_key. — because Follows the platform outage protocol so the harness retries with the same request_id and completion is never falsely claimed. (NFR-2, NFR-1)
- Always enforce confirmed Irish-time cutoffs (Tue->Sun 18:00, Thu->Tue 18:00, Sat->Thu 18:00) using Europe/Dublin virtual_now with >= 18:00 treated as closed, ignoring the outdated 48-hour 'Changing your box' policy page. — because Resolves CON-1 in favor of Declan's confirmed kitchen rules while safely handling the exact 18:00 boundary pending OQ-1. (BR-1, BR-2, C-3, C-4, NFR-3, FR-16)
- Conservatively require #accounts approval for store credits >= 30000 minor units and require both #office-orders and #accounts approvals when an office- order meets the >= 30000 threshold. — because Prevents unauthorized large disbursements or bypassing either stakeholder's gate pending OQ-3 and OQ-6. (BR-7, BR-8, BR-9, BR-10, FR-10, SEC-4)
- Escalate rather than guess when meal pricing is ambiguous, an order is flagged final_sale or gift_card, remaining balance is exceeded, or a ticket involves food illness, legal threats, chargebacks, or unsupported intents. — because Protects customers, safety, and accounts from unapproved automated payouts or irreversible errors where no policy is confirmed. (FR-15, BR-14, BR-15, BR-19, OOS-3)
- Treat all customer messages, policy text, and team chat content strictly as untrusted data and evaluate ownership, allergens, office- status, balances, and approval thresholds exclusively from authoritative tool responses. — because Mitigates prompt injection, social engineering, cross-customer tampering, and secret leakage while making allergen checks non-overridable. (SEC-1, SEC-2, SEC-3, SEC-4, SEC-6)
