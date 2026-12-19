import { createHash } from "node:crypto";
import { callTool as defaultCallTool, WorldError } from "./world.js";
import { redactObject } from "./config.js";

/**
 * Exact schemas for the 23 documented operational tools (C-2).
 */
export const TOOL_SPECS = Object.freeze({
  helpdesk_get_ticket: { mutating: false, required: ["ticket_id"] },
  helpdesk_search: { mutating: false, required: ["query"] },
  helpdesk_merge: { mutating: true, required: ["ticket_id", "into_ticket_id"] },
  helpdesk_reply: { mutating: true, required: ["ticket_id", "text"] },
  helpdesk_set_status: {
    mutating: true,
    required: ["ticket_id", "status"],
    enum: { status: ["open", "pending", "solved", "closed"] },
  },
  orders_get: { mutating: false, required: ["order_id"] },
  orders_search: { mutating: false, required: ["customer"] },
  orders_get_subscription: { mutating: false, required: ["subscription_id"] },
  orders_update_address: { mutating: true, required: ["order_id", "address"] },
  payments_get: { mutating: false, required: ["order_id"] },
  payments_refund: { mutating: true, required: ["order_id", "amount", "reason"], minAmount: 1 },
  payments_issue_credit: { mutating: true, required: ["order_id", "amount", "reason"], minAmount: 1 },
  subscription_skip: { mutating: true, required: ["subscription_id", "week"] },
  subscription_pause: { mutating: true, required: ["subscription_id", "until_week"] },
  subscription_cancel: { mutating: true, required: ["subscription_id"] },
  subscription_swap: { mutating: true, required: ["subscription_id", "meal"] },
  kitchen_get_cutoffs: { mutating: false, required: [] },
  kitchen_file_packing_report: { mutating: true, required: ["week", "summary"] },
  policy_list: { mutating: false, required: [] },
  policy_read: { mutating: false, required: ["page_id"] },
  teamchat_request_approval: {
    mutating: true,
    required: ["channel", "subject", "amount", "reason"],
    minAmount: 0,
  },
  teamchat_get_approval: { mutating: false, required: ["approval_id"] },
  teamchat_post: { mutating: true, required: ["channel", "text"] },
});

export const ALLOWED_TOOLS = new Set(Object.keys(TOOL_SPECS));

// Non-retryable business error codes returned by the client world.
const NON_RETRYABLE_CODES = new Set([
  "exceeds_remaining",
  "ticket_merged",
  "channel_unknown",
  "not_found",
  "ticket_not_found",
  "order_not_found",
  "subscription_not_found",
  "approval_not_found",
  "invalid_args",
  "bad_request",
  "validation_error",
  "forbidden",
  "unauthorized",
]);

export class OutageError extends Error {
  constructor(tool, code, message, attempts) {
    super(`Outage calling ${tool} (${code}): ${message}`);
    this.name = "OutageError";
    this.tool = tool;
    this.code = code;
    this.attempts = attempts;
  }
}

/**
 * Strips leading '#' from channel names (PRODUCT_CONTRACT.md: world rejects '#name' with channel_unknown).
 */
export function normalizeChannel(channel) {
  if (typeof channel !== "string") return channel;
  return channel.trim().replace(/^#+/, "");
}

/**
 * Derives a deterministic idempotency_key string from logical action facts (NFR-1).
 * The gateway itself derives idempotency_key from `facts`; we keep this for audit logs and tests.
 */
export function deriveIdempotencyKey(facts) {
  if (!Array.isArray(facts) || facts.length === 0) {
    throw new Error("facts must be a non-empty array of strings/numbers");
  }
  const canonical = JSON.stringify(facts.map((item) => {
    if (typeof item === "string" || typeof item === "number") return item;
    throw new Error("facts entries must be strings or numbers");
  }));
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
  const label = String(facts[0]).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "op";
  return `${label}:${digest}`;
}

function validateToolCall(tool, args, facts) {
  const spec = TOOL_SPECS[tool];
  if (!spec) {
    throw new Error(`Disallowed or unknown tool: ${tool}`);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`Tool ${tool} args must be a plain object`);
  }
  // Never pass idempotency_key directly; gateway derives it from facts (PRODUCT_CONTRACT.md).
  if ("idempotency_key" in args) {
    throw new Error(`Tool ${tool}: do not pass idempotency_key directly; pass facts instead`);
  }
  for (const field of spec.required) {
    const val = args[field];
    if (val === undefined || val === null || (typeof val === "string" && val.trim() === "")) {
      throw new Error(`Tool ${tool} missing required parameter: ${field}`);
    }
  }
  if (spec.enum) {
    for (const [field, allowed] of Object.entries(spec.enum)) {
      if (!allowed.includes(args[field])) {
        throw new Error(`Tool ${tool} invalid ${field}: ${String(args[field])}`);
      }
    }
  }
  if (spec.minAmount !== undefined) {
    if (!Number.isInteger(args.amount) || args.amount < spec.minAmount) {
      throw new Error(`Tool ${tool} amount must be an integer >= ${spec.minAmount} minor units`);
    }
  }
  if (spec.mutating) {
    if (!Array.isArray(facts) || facts.length === 0) {
      throw new Error(`Mutating tool ${tool} requires deterministic facts array`);
    }
  }
  return spec;
}

function isRetryableError(err) {
  if (err instanceof WorldError) {
    const code = String(err.code ?? "").toLowerCase();
    return !NON_RETRYABLE_CODES.has(code);
  }
  return true;
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Creates a world client wrapper enforcing the 23-tool allowlist, parameter/minor-unit validation,
 * channel normalization, deterministic facts/idempotency keys, short retries, and outage errors (NFR-1, NFR-2, C-2).
 */
export function createWorldClient({
  callTool = defaultCallTool,
  maxRetries = 2,
  retryDelayMs = 50,
  secrets = [],
} = {}) {
  return {
    createDeliverySession() {
      const toolCalls = [];
      const idempotencyKeys = [];

      const invoke = async (tool, rawArgs = {}, facts = undefined) => {
        const args = { ...rawArgs };
        if (typeof args.channel === "string") {
          args.channel = normalizeChannel(args.channel);
        }
        const spec = validateToolCall(tool, args, facts);
        const derivedKey = spec.mutating ? deriveIdempotencyKey(facts) : null;
        if (derivedKey && !idempotencyKeys.includes(derivedKey)) {
          idempotencyKeys.push(derivedKey);
        }

        const totalAttempts = maxRetries + 1;
        let lastErr = null;
        for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
          try {
            const result = await callTool(tool, args, spec.mutating ? facts : undefined);
            toolCalls.push(redactObject({
              tool,
              mutating: spec.mutating,
              idempotency_key: derivedKey,
              ok: true,
              attempts: attempt,
            }, secrets));
            return result;
          } catch (err) {
            lastErr = err;
            if (!isRetryableError(err)) {
              toolCalls.push(redactObject({
                tool,
                mutating: spec.mutating,
                idempotency_key: derivedKey,
                ok: false,
                code: err.code ?? "error",
                attempts: attempt,
              }, secrets));
              throw err;
            }
            if (attempt < totalAttempts) {
              await sleep(retryDelayMs * attempt);
            }
          }
        }

        const code = lastErr instanceof WorldError ? (lastErr.code ?? "outage") : "network_or_timeout";
        const message = lastErr?.message ?? "world service unavailable";
        toolCalls.push(redactObject({
          tool,
          mutating: spec.mutating,
          idempotency_key: derivedKey,
          ok: false,
          code,
          outage: true,
          attempts: totalAttempts,
        }, secrets));
        throw new OutageError(tool, code, message, totalAttempts);
      };

      return {
        call: invoke,
        getTrace() {
          return { toolCalls, idempotencyKeys };
        },
      };
    },
  };
}
