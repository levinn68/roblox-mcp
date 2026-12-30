import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const unavailable = (tool) => ({
  content: [{ type: "text", text: `${tool}: Studio connector is not paired. Run the Roblox Studio plugin and complete pairing first.` }],
  isError: true
});

export function buildMcpServer() {
  const server = new McpServer({ name: "roblox-studio-mcp", version: "0.1.0" });

  server.tool("roblox_status", "Check whether a Roblox Studio bridge is connected.", {}, async () => ({
    content: [{ type: "text", text: "MCP server online. Studio bridge is not connected in this serverless starter." }]
  }));

  server.tool("execute_luau", "Execute Luau in the paired Roblox Studio session. Use only for authorized development tasks.", {
    code: z.string().min(1).max(20000),
    confirm: z.boolean().default(false)
  }, async ({ confirm }) => confirm ? unavailable("execute_luau") : ({
    content: [{ type: "text", text: "Execution requires confirm=true and an authenticated, paired Studio bridge." }],
    isError: true
  }));

  server.tool("inspect_instance", "Inspect an instance by its Explorer path.", {
    path: z.string().min(1).max(512)
  }, async () => unavailable("inspect_instance"));

  server.tool("search_game_tree", "Search the Roblox Studio data model by name or class.", {
    query: z.string().min(1).max(256),
    scope: z.enum(["Workspace", "ReplicatedStorage", "ServerScriptService", "StarterGui", "StarterPlayer"]).default("Workspace")
  }, async () => unavailable("search_game_tree"));

  server.tool("script_read", "Read a Script, LocalScript, or ModuleScript source.", {
    path: z.string().min(1).max(512)
  }, async () => unavailable("script_read"));

  server.tool("script_edit", "Replace script source. Destructive edits require confirm=true.", {
    path: z.string().min(1).max(512),
    source: z.string().max(50000),
    confirm: z.boolean().default(false)
  }, async ({ confirm }) => confirm ? unavailable("script_edit") : ({
    content: [{ type: "text", text: "Editing requires confirm=true and an authenticated, paired Studio bridge." }],
    isError: true
  }));

  server.tool("start_stop_play", "Start or stop a Roblox Studio playtest.", {
    action: z.enum(["start", "stop"])
  }, async () => unavailable("start_stop_play"));

  return server;
}

export function createServer() {
  const server = buildMcpServer();
  return {
    async handleRequest(req) {
      // SDK transport wiring is deliberately isolated here. Vercel serverless
      // deployments need a stateless Streamable HTTP transport implementation.
      // Returning an explicit diagnostic prevents pretending a live session exists.
      return {
        status: 501,
        headers: { "content-type": "application/json" },
        body: { error: "MCP transport adapter pending", server: "roblox-studio-mcp", version: "0.1.0" }
      };
    }
  };
}
