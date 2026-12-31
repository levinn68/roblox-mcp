#!/usr/bin/env node
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

process.env.MCP_STDIO_MODE = "1";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getConfig } from "./src/config.js";
import { createLogger } from "./src/logger.js";
import { createBridgeStore } from "./src/bridge/store.js";
import { BridgeService } from "./src/bridge/service.js";
import { buildMcpServer } from "./src/mcp-server.js";
import { createAppServer } from "./server.js";

async function main() {
  const config = getConfig(process.env);
  const logger = createLogger(config.logLevel, { stderrOnly: true });
  const store = createBridgeStore(config);
  const bridge = new BridgeService({ store, config, logger });

  let httpServer = null;
  const bridgePortRaw = process.env.ROBLOX_BRIDGE_PORT;
  const bridgePort = bridgePortRaw ? Number.parseInt(bridgePortRaw, 10) : 0;

  if (Number.isFinite(bridgePort) && bridgePort > 0) {
    const app = createAppServer({ env: process.env, store });
    httpServer = app.server;
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(bridgePort, "0.0.0.0", () => {
        httpServer.off("error", reject);
        logger.info("stdio_http_bridge_listening", {
          port: bridgePort,
          storeBackend: store.backend,
          durable: store.durable
        });
        resolve();
      });
    });
  }

  const mcpServer = buildMcpServer({ bridge, config });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await transport.close();
    } catch {
      // ignore
    }
    try {
      await mcpServer.close();
    } catch {
      // ignore
    }
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await mcpServer.connect(transport);
  logger.info("roblox_mcp_stdio_ready", {
    storeBackend: store.backend,
    durable: store.durable,
    httpBridgePort: bridgePort > 0 ? bridgePort : null
  });
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      service: "roblox-mcp",
      msg: "stdio_fatal",
      error: err?.message || String(err)
    })
  );
  process.exit(1);
});
