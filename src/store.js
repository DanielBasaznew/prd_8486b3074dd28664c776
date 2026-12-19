import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactObject } from "./config.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS processed_requests (
  request_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  virtual_now TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_dedup (
  dedup_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  order_id TEXT,
  subscription_id TEXT,
  customer TEXT,
  merged_into TEXT,
  status TEXT,
  action_status TEXT,
  last_reply_step TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_actions (
  action_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  order_id TEXT,
  subscription_id TEXT,
  customer TEXT,
  operation TEXT NOT NULL,
  parameters_json TEXT NOT NULL DEFAULT '{}',
  amount INTEGER,
  required_approvals_json TEXT NOT NULL DEFAULT '[]',
  approval_statuses_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refund_ledger (
  refund_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  settled_at TEXT,
  request_id TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS packing_counts (
  iso_week TEXT NOT NULL,
  delivery_day TEXT NOT NULL,
  skips INTEGER NOT NULL DEFAULT 0,
  pauses INTEGER NOT NULL DEFAULT 0,
  swaps INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (iso_week, delivery_day)
);

CREATE TABLE IF NOT EXISTS packing_events (
  event_key TEXT PRIMARY KEY,
  iso_week TEXT NOT NULL,
  delivery_day TEXT NOT NULL,
  field TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  virtual_now TEXT NOT NULL,
  ticket_id TEXT,
  order_id TEXT,
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  idempotency_keys_json TEXT NOT NULL DEFAULT '[]',
  approval_ids_json TEXT NOT NULL DEFAULT '[]',
  rules_json TEXT NOT NULL DEFAULT '[]',
  outcome TEXT NOT NULL,
  message TEXT,
  created_at TEXT NOT NULL
);
`;

export function createStore(dbPath, { secrets = [] } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);

  const parseJson = (text, fallback) => {
    try { return JSON.parse(text); } catch { return fallback; }
  };

  return {
    db,

    getProcessedRequest(requestId) {
      const row = db.prepare("SELECT * FROM processed_requests WHERE request_id = ?").get(requestId);
      if (!row) return null;
      return { ...row, response: parseJson(row.response_json, null) };
    },

    saveProcessedRequest({ request_id, kind, virtual_now, http_status, response }) {
      db.prepare(`
        INSERT OR IGNORE INTO processed_requests (request_id, kind, virtual_now, http_status, response_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(request_id, kind, virtual_now, http_status, JSON.stringify(response), virtual_now);
    },

    getEventDedup(dedupKey) {
      const row = db.prepare("SELECT * FROM event_dedup WHERE dedup_key = ?").get(dedupKey);
      if (!row) return null;
      return { ...row, response: parseJson(row.response_json, null) };
    },

    saveEventDedup({ dedup_key, kind, entity_id, request_id, response, virtual_now }) {
      db.prepare(`
        INSERT OR IGNORE INTO event_dedup (dedup_key, kind, entity_id, request_id, response_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(dedup_key, kind, entity_id, request_id, JSON.stringify(response), virtual_now);
    },

    getTicket(ticketId) {
      const row = db.prepare("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId);
      if (!row) return null;
      return { ...row, data: parseJson(row.data_json, {}) };
    },

    saveTicket(ticket) {
      const existing = this.getTicket(ticket.ticket_id);
      const updatedAt = ticket.updated_at ?? existing?.updated_at ?? "";
      db.prepare(`
        INSERT INTO tickets (ticket_id, order_id, subscription_id, customer, merged_into, status, action_status, last_reply_step, data_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ticket_id) DO UPDATE SET
          order_id = COALESCE(excluded.order_id, tickets.order_id),
          subscription_id = COALESCE(excluded.subscription_id, tickets.subscription_id),
          customer = COALESCE(excluded.customer, tickets.customer),
          merged_into = COALESCE(excluded.merged_into, tickets.merged_into),
          status = COALESCE(excluded.status, tickets.status),
          action_status = COALESCE(excluded.action_status, tickets.action_status),
          last_reply_step = COALESCE(excluded.last_reply_step, tickets.last_reply_step),
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `).run(
        ticket.ticket_id,
        ticket.order_id ?? existing?.order_id ?? null,
        ticket.subscription_id ?? existing?.subscription_id ?? null,
        ticket.customer ?? existing?.customer ?? null,
        ticket.merged_into ?? existing?.merged_into ?? null,
        ticket.status ?? existing?.status ?? null,
        ticket.action_status ?? existing?.action_status ?? null,
        ticket.last_reply_step ?? existing?.last_reply_step ?? null,
        JSON.stringify(redactObject(ticket.data ?? existing?.data ?? {}, secrets)),
        updatedAt,
      );
    },

    getPendingAction(actionId) {
      const row = db.prepare("SELECT * FROM pending_actions WHERE action_id = ?").get(actionId);
      if (!row) return null;
      return hydratePendingAction(row, parseJson);
    },

    findPendingActionsByApprovalId(approvalId) {
      const rows = db.prepare("SELECT * FROM pending_actions").all();
      return rows
        .map((row) => hydratePendingAction(row, parseJson))
        .filter((a) => a.approval_statuses && Object.hasOwn(a.approval_statuses, approvalId));
    },

    savePendingAction(action) {
      db.prepare(`
        INSERT INTO pending_actions (
          action_id, ticket_id, order_id, subscription_id, customer,
          operation, parameters_json, amount, required_approvals_json,
          approval_statuses_json, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(action_id) DO UPDATE SET
          approval_statuses_json = excluded.approval_statuses_json,
          state = excluded.state,
          parameters_json = excluded.parameters_json,
          updated_at = excluded.updated_at
      `).run(
        action.action_id,
        action.ticket_id,
        action.order_id ?? null,
        action.subscription_id ?? null,
        action.customer ?? null,
        action.operation,
        JSON.stringify(action.parameters ?? {}),
        action.amount ?? null,
        JSON.stringify(action.required_approvals ?? []),
        JSON.stringify(action.approval_statuses ?? {}),
        action.state,
        action.created_at,
        action.updated_at,
      );
    },

    getRefund(refundId) {
      const row = db.prepare("SELECT * FROM refund_ledger WHERE refund_id = ?").get(refundId);
      if (!row) return null;
      return { ...row, data: parseJson(row.data_json, {}) };
    },

    upsertRefundSettlement({ refund_id, order_id, amount, status, settled_at, request_id, data = {}, updated_at }) {
      db.prepare(`
        INSERT INTO refund_ledger (refund_id, order_id, amount, status, settled_at, request_id, data_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(refund_id) DO UPDATE SET
          order_id = excluded.order_id,
          amount = excluded.amount,
          status = excluded.status,
          settled_at = COALESCE(excluded.settled_at, refund_ledger.settled_at),
          request_id = COALESCE(refund_ledger.request_id, excluded.request_id),
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `).run(
        refund_id,
        order_id,
        amount,
        status,
        settled_at ?? null,
        request_id ?? null,
        JSON.stringify(redactObject(data, secrets)),
        updated_at,
      );
    },

    incrementPackingCount(isoWeek, deliveryDay, field, eventKey = null) {
      if (!["skips", "pauses", "swaps"].includes(field)) {
        throw new Error(`Invalid packing count field: ${field}`);
      }
      if (eventKey) {
        const res = db.prepare(`
          INSERT OR IGNORE INTO packing_events (event_key, iso_week, delivery_day, field)
          VALUES (?, ?, ?, ?)
        `).run(eventKey, isoWeek, deliveryDay, field);
        if (res.changes === 0) return false;
      }
      db.prepare(`
        INSERT INTO packing_counts (iso_week, delivery_day, skips, pauses, swaps)
        VALUES (?, ?, 0, 0, 0)
        ON CONFLICT(iso_week, delivery_day) DO NOTHING
      `).run(isoWeek, deliveryDay);
      db.prepare(`UPDATE packing_counts SET ${field} = ${field} + 1 WHERE iso_week = ? AND delivery_day = ?`)
        .run(isoWeek, deliveryDay);
      return true;
    },

    getPackingCountsForWeek(isoWeek) {
      const rows = db.prepare("SELECT delivery_day, skips, pauses, swaps FROM packing_counts WHERE iso_week = ?").all(isoWeek);
      const summary = {
        Tuesday: { skips: 0, pauses: 0, swaps: 0 },
        Thursday: { skips: 0, pauses: 0, swaps: 0 },
        Saturday: { skips: 0, pauses: 0, swaps: 0 },
      };
      for (const row of rows) {
        if (summary[row.delivery_day]) {
          summary[row.delivery_day] = { skips: row.skips, pauses: row.pauses, swaps: row.swaps };
        }
      }
      return summary;
    },

    appendAuditLog(entry) {
      const clean = redactObject(entry, secrets);
      db.prepare(`
        INSERT INTO audit_log (
          request_id, kind, virtual_now, ticket_id, order_id,
          tool_calls_json, idempotency_keys_json, approval_ids_json,
          rules_json, outcome, message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        clean.request_id,
        clean.kind,
        clean.virtual_now,
        clean.ticket_id ?? null,
        clean.order_id ?? null,
        JSON.stringify(clean.tool_calls ?? []),
        JSON.stringify(clean.idempotency_keys ?? []),
        JSON.stringify(clean.approval_ids ?? []),
        JSON.stringify(clean.rules ?? []),
        clean.outcome,
        clean.message ?? null,
        clean.virtual_now,
      );
    },

    getAuditLogs({ request_id } = {}) {
      const rows = request_id
        ? db.prepare("SELECT * FROM audit_log WHERE request_id = ? ORDER BY id ASC").all(request_id)
        : db.prepare("SELECT * FROM audit_log ORDER BY id ASC").all();
      return rows.map((row) => ({
        ...row,
        tool_calls: parseJson(row.tool_calls_json, []),
        idempotency_keys: parseJson(row.idempotency_keys_json, []),
        approval_ids: parseJson(row.approval_ids_json, []),
        rules: parseJson(row.rules_json, []),
      }));
    },

    close() {
      db.close();
    },
  };
}

function hydratePendingAction(row, parseJson) {
  return {
    ...row,
    parameters: parseJson(row.parameters_json, {}),
    required_approvals: parseJson(row.required_approvals_json, []),
    approval_statuses: parseJson(row.approval_statuses_json, {}),
  };
}
