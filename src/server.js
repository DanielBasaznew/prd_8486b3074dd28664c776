import { createServer as createHttpServer } from "node:http";
import { pathToFileURL } from "node:url";
import { collectSecrets, loadConfig, redactText } from "./config.js";
import { createStore } from "./store.js";
import { createWorldClient } from "./tools.js";
import { createDeliveryHandler } from "./handlers.js";
import { createWorkflowHandlers } from "./workflows.js";
import { formatSummary } from "./context.js";

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) {
        reject(new Error("empty_body"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Creates the Larkspur Pantry Box Desk HTTP server (vdh.product/1).
 * Exposes only GET /health and POST /deliver on 127.0.0.1 with no self-managed webhook auth (C-1).
 */
export function createAppServer({
  env = process.env,
  callTool = undefined,
  maxRetries = 2,
  retryDelayMs = undefined,
  extraSecrets = [],
  logger = null,
  workflowHandlers = createWorkflowHandlers(),
} = {}) {
  const config = loadConfig(env);
  const secrets = collectSecrets(env, [config.gatewayToken, ...extraSecrets]);
  const store = createStore(config.dbPath, { secrets });
  const worldClient = createWorldClient({
    ...(callTool ? { callTool } : {}),
    maxRetries,
    retryDelayMs: retryDelayMs ?? config.retryDelayMs,
    secrets,
  });

  const handleDelivery = createDeliveryHandler({
    store,
    worldClient,
    secrets,
    logger,
    workflowHandlers,
  });

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", version: config.version });
      return;
    }

    if (req.method === "POST" && url.pathname === "/deliver") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const reason = err?.message === "payload_too_large"
          ? "Malformed delivery: payload exceeds size limit"
          : "Malformed delivery: invalid JSON body";
        sendJson(res, 200, {
          status: "rejected",
          summary: formatSummary(reason, ["SEC-5"], secrets),
        });
        return;
      }

      try {
        const result = await handleDelivery(body);
        sendJson(res, result.httpStatus, result.body);
      } catch (err) {
        const msg = redactText(err?.message ?? "internal error", secrets);
        if (typeof logger === "function") {
          try { logger({ level: "error", message: msg }); } catch { /* ignore */ }
        }
        sendJson(res, 503, {
          error: "internal_error",
          summary: formatSummary("Temporary error processing delivery; please retry.", ["NFR-2"], secrets),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  return {
    server,
    config,
    store,
    worldClient,
    secrets,
    async listen(port = config.port) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, config.host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const address = server.address();
      return { host: config.host, port: address.port, url: `http://${config.host}:${address.port}` };
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  const app = createAppServer({
    logger: (entry) => {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    },
  });
  app.listen().then(({ url }) => {
    process.stdout.write(`${JSON.stringify({ event: "server_started", url, version: app.config.version })}\n`);
  }).catch((err) => {
    process.stderr.write(`${JSON.stringify({ event: "server_failed", error: redactText(err?.message ?? "unknown", app.secrets) })}\n`);
    process.exit(1);
  });

  const shutdown = async () => {
    try { await app.close(); } finally { process.exit(0); }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
