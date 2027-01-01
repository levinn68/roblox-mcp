import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { buildMcpServer } from "./mcp-server.js";
import { attachProTools } from "./pro-tools.js";

export function attachPairingTool(server, { bridge, config }) {
  server.tool(
    "create_pairing_token",
    "Generate a fresh one-time Roblox Studio pairing token (valid 10 minutes) directly from chat so the user can paste it into the Roblox Studio MCP Connector plugin without using curl or terminal.",
    {
      label: z.string().min(1).max(120).default("Roblox Studio").describe("Optional friendly label for this Studio session."),
      ttlMinutes: z.number().int().min(1).max(60).default(10).describe("Token validity in minutes (1-60, default 10).")
    },
    async ({ label, ttlMinutes }) => {
      try {
        const tokenInfo = await bridge.createPairingToken({
          label,
          ttlMs: ttlMinutes * 60 * 1000
        });
        const bridgeUrl = config?.publicBaseUrl || "https://roblox-mcp-tau.vercel.app";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  tool: "create_pairing_token",
                  bridgeUrl,
                  ...tokenInfo
                },
                null,
                2
              )
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  error: {
                    code: "PAIRING_TOKEN_ERROR",
                    message: err?.message || "Failed to create pairing token."
                  }
                },
                null,
                2
              )
            }
          ]
        };
      }
    }
  );
  return server;
}

export async function handleMcpHttpRequestWithPairing(req, res, { bridge, config, logger, parsedBody }) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Allow", "POST, OPTIONS");
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed. Stateless Streamable HTTP MCP endpoint accepts POST requests."
        },
        id: null
      })
    );
    return;
  }

  const server = attachProTools(
    attachPairingTool(buildMcpServer({ bridge, config }), { bridge, config }),
    { bridge, config }
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch (err) {
    logger?.error("mcp_transport_error", { message: err?.message });
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null
        })
      );
    }
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
