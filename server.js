import http from "node:http";
import { fileURLToPath } from "node:url";
import { handleMcpEndpoint } from "./api/mcp.js";
import { getRuntime, handleBridgeAction, handleHealthRequest, sendJson } from "./src/http/runtime.js";

export async function handleAppRequest(req, res, existingRuntime = null) {
  let runtime = existingRuntime;
  if (!runtime) {
    try {
      runtime = getRuntime();
    } catch (err) {
      return sendJson(res, 500, {
        ok: false,
        error: {
          code: "SERVER_INIT_ERROR",
          message: err?.message || "Server initialization failed"
        }
      });
    }
  }

  try {
    const urlObj = new URL(req.url || "/", "http://localhost");
    const pathname = urlObj.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/health" || pathname === "/api/health") {
      return await handleHealthRequest(req, res, runtime);
    }

    if (pathname === "/mcp" || pathname === "/api/mcp") {
      return await handleMcpEndpoint(req, res, runtime);
    }

    if (pathname.startsWith("/api/bridge/")) {
      const action = pathname.slice("/api/bridge/".length);
      return await handleBridgeAction(req, res, action, runtime);
    }

    if (pathname === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: runtime.config.serviceName,
        version: runtime.config.serviceVersion,
        storeBackend: runtime.store.backend,
        durable: runtime.store.durable,
        endpoints: {
          health: "/health",
          mcp: "/mcp",
          bridge: "/api/bridge/:action"
        }
      });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    runtime.logger?.error("http_server_error", { message: err?.message });
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
    }
  }
}

export function createAppServer(runtimeOverrides = {}) {
  const runtime = getRuntime(runtimeOverrides);
  const server = http.createServer((req, res) => {
    handleAppRequest(req, res, runtime).catch((err) => {
      runtime.logger?.error("http_server_unhandled", { message: err?.message });
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
      }
    });
  });

  return { server, runtime };
}

export default async function handler(req, res) {
  return handleAppRequest(req, res);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { server, runtime } = createAppServer();
  if (!runtime.config.mcpAuthToken) {
    console.warn(
      "[roblox-mcp] WARNING: MCP_AUTH_TOKEN is not set. Protected endpoints will reject requests until configured."
    );
  }
  server.listen(runtime.config.port, "0.0.0.0", () => {
    runtime.logger.info("server_started", {
      port: runtime.config.port,
      storeBackend: runtime.store.backend,
      durable: runtime.store.durable
    });
  });
}
