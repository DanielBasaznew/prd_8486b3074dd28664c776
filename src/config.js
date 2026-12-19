import { join } from "node:path";

/**
 * Loads runtime configuration from environment variables (vdh.product/1).
 * Never exposes secret values in logs or outbound messages (SEC-2).
 */
export function loadConfig(env = process.env) {
  const portRaw = env.PORT ?? "3000";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT value: ${String(portRaw)}`);
  }

  const version = typeof env.PRODUCT_VERSION === "string" && env.PRODUCT_VERSION.trim()
    ? env.PRODUCT_VERSION.trim()
    : "0.0.0";

  const stateDir = typeof env.PRODUCT_STATE_DIR === "string" && env.PRODUCT_STATE_DIR.trim()
    ? env.PRODUCT_STATE_DIR.trim()
    : join(process.cwd(), ".state");

  const gatewayUrl = typeof env.WORLD_GATEWAY_URL === "string"
    ? env.WORLD_GATEWAY_URL.trim().replace(/\/+$/, "")
    : "";

  const gatewayToken = typeof env.WORLD_GATEWAY_TOKEN === "string"
    ? env.WORLD_GATEWAY_TOKEN
    : "";

  const retryDelayRaw = env.WORLD_RETRY_DELAY_MS;
  const retryDelayMs = retryDelayRaw !== undefined ? Number.parseInt(retryDelayRaw, 10) : 50;

  return {
    host: "127.0.0.1",
    port,
    version,
    stateDir,
    dbPath: join(stateDir, "larkspur.sqlite"),
    gatewayUrl,
    gatewayToken,
    retryDelayMs: Number.isInteger(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 50,
  };
}

/**
 * Collects known runtime secret values to scrub from logs and outbound text (SEC-2, NFR-5).
 */
export function collectSecrets(env = process.env, extra = []) {
  const secretKeys = [
    "WORLD_GATEWAY_TOKEN",
    "APP_TOKEN",
    "API_KEY",
    "SECRET",
    "PASSWORD",
    "TOKEN",
    "WEBHOOK_SECRET",
  ];
  const values = new Set();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length < 4) continue;
    const upper = k.toUpperCase();
    if (secretKeys.some((marker) => upper.includes(marker))) {
      values.add(v);
    }
  }
  for (const item of extra) {
    if (typeof item === "string" && item.length >= 4) {
      values.add(item);
    }
  }
  return [...values];
}

const SENSITIVE_FIELD_RE = /^(token|secret|password|authorization|api[_-]?key|credential|world_gateway_token|bearer)$/i;

/**
 * Redacts known secret strings from plain text (SEC-2).
 */
export function redactText(text, secrets = []) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  // Redact Bearer tokens generically.
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  return out;
}

/**
 * Recursively redacts sensitive keys and secret values from structured objects for audit logs (NFR-5, SEC-2).
 */
export function redactObject(value, secrets = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value, secrets);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, secrets));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactObject(v, secrets);
    }
  }
  return out;
}
