import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppServer } from "../src/server.js";

export function createTempStateDir(prefix = "larkspur-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

export async function getJson(url) {
  const res = await fetch(url);
  const json = await res.json();
  return { status: res.status, body: json };
}

/**
 * Starts a local app server bound to 127.0.0.1 with ephemeral port 0.
 */
export async function startTestApp({
  stateDir,
  version = "1.0.0-test",
  callTool,
  maxRetries = 2,
  retryDelayMs = 5,
  extraEnv = {},
  extraSecrets = [],
  workflowHandlers = undefined,
}) {
  const logs = [];
  const env = {
    PORT: "0",
    PRODUCT_VERSION: version,
    PRODUCT_STATE_DIR: stateDir,
    WORLD_GATEWAY_TOKEN: "secret-gateway-token-xyz-987",
    APP_TOKEN: "secret-app-token-abc-123",
    ...extraEnv,
  };
  const app = createAppServer({
    env,
    callTool,
    maxRetries,
    retryDelayMs,
    extraSecrets,
    logger: (entry) => logs.push(entry),
    workflowHandlers,
  });
  const info = await app.listen(0);
  return {
    app,
    url: info.url,
    logs,
    async stop() {
      await app.close();
    },
  };
}

/**
 * Starts a mock HTTP world gateway implementing GET /tools and POST /call (vdh.product/1).
 */
export async function startMockWorldGateway({ token = "secret-gw-token-1234", onCall }) {
  const requests = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "bad token" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/tools") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tools: [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/call") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push(body);
        try {
          const result = await onCall(body.tool, body.args, body.facts);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: false,
            error: { code: err.code ?? "error", message: err.message ?? "failed" },
          }));
        }
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "unknown path" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
