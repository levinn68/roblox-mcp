import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { SERVICE_NAME, SERVICE_VERSION } from "./config.js";
import { BridgeError } from "./bridge/service.js";

const sessionIdSchema = z
  .string()
  .min(4)
  .max(64)
  .optional()
  .describe("Target Roblox Studio session ID (required when multiple Studio sessions are connected).");

const timeoutMsSchema = z
  .number()
  .int()
  .min(200)
  .max(25000)
  .optional()
  .describe("Optional command timeout in milliseconds (200-25000).");

const ROBLOX_SCOPES = [
  "game",
  "Workspace",
  "Players",
  "Lighting",
  "ReplicatedFirst",
  "ReplicatedStorage",
  "ServerScriptService",
  "ServerStorage",
  "StarterGui",
  "StarterPack",
  "StarterPlayer",
  "SoundService",
  "TextChatService",
  "Teams"
];

function okResponse(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
  };
}

function errorResponse(code, message, details = undefined) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: false,
            error: {
              code,
              message,
              ...(details ? { details } : {})
            }
          },
          null,
          2
        )
      }
    ],
    isError: true
  };
}

async function dispatchToStudio(bridge, { sessionId, tool, args, timeoutMs }) {
  try {
    const outcome = await bridge.executeCommand({ sessionId, tool, args, timeoutMs });
    if (!outcome.ok) {
      return errorResponse(
        "STUDIO_EXECUTION_ERROR",
        outcome.error || `Roblox Studio failed while executing '${tool}'.`,
        {
          commandId: outcome.commandId,
          sessionId: outcome.sessionId,
          durationMs: outcome.durationMs
        }
      );
    }
    return okResponse({
      ok: true,
      tool,
      sessionId: outcome.sessionId,
      commandId: outcome.commandId,
      durationMs: outcome.durationMs,
      result: outcome.result
    });
  } catch (err) {
    if (err instanceof BridgeError) {
      return errorResponse(err.code, err.message);
    }
    return errorResponse("INTERNAL_BRIDGE_ERROR", err?.message || "Unexpected bridge error.");
  }
}

export function buildMcpServer({ bridge, config }) {
  const server = new McpServer({
    name: SERVICE_NAME,
    version: SERVICE_VERSION
  });

  server.tool(
    "roblox_status",
    "Check Roblox MCP server health, durable bridge backend status, and paired Roblox Studio sessions.",
    {
      sessionId: sessionIdSchema
    },
    async ({ sessionId }) => {
      try {
        if (sessionId) {
          const session = await bridge.getSession(sessionId);
          return okResponse({
            ok: true,
            service: SERVICE_NAME,
            version: SERVICE_VERSION,
            storeBackend: bridge.store.backend,
            durable: bridge.store.durable,
            connected: Boolean(session && session.online),
            session
          });
        }
        const sessions = await bridge.listSessions();
        return okResponse({
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          storeBackend: bridge.store.backend,
          durable: bridge.store.durable,
          activeSessionCount: sessions.length,
          onlineSessionCount: sessions.filter((s) => s.online).length,
          sessions,
          pairingHint:
            sessions.length === 0
              ? "No Roblox Studio session is paired. Request a pairing token via POST /api/bridge/pairing-token and enter it in the Roblox Studio connector plugin."
              : undefined
        });
      } catch (err) {
        return errorResponse("STATUS_ERROR", err?.message || "Failed to retrieve bridge status.");
      }
    }
  );

  server.tool(
    "execute_luau",
    "Execute Luau code inside a paired Roblox Studio session. Destructive/privileged operation: requires confirm=true and plugin-side execution opt-in.",
    {
      code: z.string().min(1).max(20000).describe("Luau source code to execute in Studio."),
      confirm: z.boolean().default(false).describe("Must be set to true to explicitly confirm Luau execution."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ code, confirm, sessionId, timeoutMs }) => {
      if (!confirm) {
        return errorResponse(
          "CONFIRMATION_REQUIRED",
          "execute_luau is a privileged operation and requires confirm=true."
        );
      }
      return dispatchToStudio(bridge, {
        sessionId,
        tool: "execute_luau",
        args: { code },
        timeoutMs
      });
    }
  );

  server.tool(
    "inspect_instance",
    "Inspect a Roblox Instance by its Explorer path (e.g. 'Workspace.Baseplate' or 'ServerScriptService.Main'). Returns className, properties, attributes, and children.",
    {
      path: z.string().min(1).max(512).describe("Dot-separated Explorer path starting from a service or 'game'."),
      includeChildren: z.boolean().default(true).describe("Include direct children summaries."),
      maxChildren: z.number().int().min(1).max(200).default(50),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, includeChildren, maxChildren, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "inspect_instance",
        args: { path, includeChildren, maxChildren },
        timeoutMs
      })
  );

  server.tool(
    "search_game_tree",
    "Search the Roblox Studio DataModel hierarchy by instance name or ClassName.",
    {
      query: z.string().min(1).max(256).describe("Case-insensitive name or class substring to match."),
      scope: z.enum(ROBLOX_SCOPES).default("Workspace").describe("Root service or 'game' to search under."),
      className: z.string().min(1).max(128).optional().describe("Optional exact ClassName filter (e.g. 'Script', 'Part')."),
      maxResults: z.number().int().min(1).max(200).default(50),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ query, scope, className, maxResults, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "search_game_tree",
        args: { query, scope, className: className || null, maxResults },
        timeoutMs
      })
  );

  server.tool(
    "script_read",
    "Read the source code of a Script, LocalScript, or ModuleScript in Roblox Studio.",
    {
      path: z.string().min(1).max(512).describe("Explorer path to the Script, LocalScript, or ModuleScript."),
      startLine: z.number().int().min(1).optional().describe("Optional 1-indexed start line."),
      endLine: z.number().int().min(1).optional().describe("Optional 1-indexed end line."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, startLine, endLine, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "script_read",
        args: { path, startLine: startLine ?? null, endLine: endLine ?? null },
        timeoutMs
      })
  );

  server.tool(
    "script_edit",
    "Replace or patch the source code of a Script, LocalScript, or ModuleScript in Roblox Studio. Requires confirm=true.",
    {
      path: z.string().min(1).max(512).describe("Explorer path to the script."),
      mode: z.enum(["replace", "patch"]).default("replace").describe("'replace' overwrites full source; 'patch' replaces targetText with replacementText."),
      source: z.string().max(100000).optional().describe("Full new Luau source (required when mode='replace')."),
      targetText: z.string().min(1).max(50000).optional().describe("Exact substring to replace (required when mode='patch')."),
      replacementText: z.string().max(50000).optional().describe("Replacement substring (required when mode='patch')."),
      confirm: z.boolean().default(false).describe("Must be set to true to explicitly confirm script modification."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, mode, source, targetText, replacementText, confirm, sessionId, timeoutMs }) => {
      if (!confirm) {
        return errorResponse(
          "CONFIRMATION_REQUIRED",
          "script_edit modifies Roblox Studio scripts and requires confirm=true."
        );
      }
      if (mode === "replace" && typeof source !== "string") {
        return errorResponse("INVALID_ARGUMENTS", "mode='replace' requires the 'source' string parameter.");
      }
      if (mode === "patch" && (typeof targetText !== "string" || typeof replacementText !== "string")) {
        return errorResponse(
          "INVALID_ARGUMENTS",
          "mode='patch' requires both 'targetText' and 'replacementText' string parameters."
        );
      }
      return dispatchToStudio(bridge, {
        sessionId,
        tool: "script_edit",
        args: { path, mode, source: source ?? null, targetText: targetText ?? null, replacementText: replacementText ?? null },
        timeoutMs
      });
    }
  );

  server.tool(
    "start_stop_play",
    "Start, run, or stop a Roblox Studio playtest session.",
    {
      action: z.enum(["start", "run", "stop", "status"]).describe("Playtest action: 'start' (Play), 'run' (Run server), 'stop', or 'status'."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ action, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "start_stop_play",
        args: { action },
        timeoutMs
      })
  );

  server.tool(
    "get_selected_instance",
    "Get the instances currently selected in the Roblox Studio Explorer.",
    {
      includeProperties: z.boolean().default(false).describe("Include key properties for each selected instance."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ includeProperties, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "get_selected_instance",
        args: { includeProperties },
        timeoutMs
      })
  );

  server.tool(
    "get_game_services",
    "List standard top-level Roblox DataModel services and their child counts.",
    {
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "get_game_services",
        args: {},
        timeoutMs
      })
  );

  server.tool(
    "create_instance",
    "Create a new Roblox Instance under a specified parent path with optional name and initial properties.",
    {
      className: z.string().min(1).max(128).describe("Roblox Instance ClassName (e.g. 'Part', 'Folder', 'Script', 'RemoteEvent')."),
      parentPath: z.string().min(1).max(512).describe("Explorer path of the parent instance (e.g. 'Workspace' or 'ReplicatedStorage.Remotes')."),
      name: z.string().min(1).max(128).optional().describe("Optional Name for the new instance."),
      properties: z.record(z.unknown()).optional().describe("Optional map of property names to JSON values (primitives or typed objects like {type:'Vector3', x:0, y:5, z:0})."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ className, parentPath, name, properties, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "create_instance",
        args: { className, parentPath, name: name || null, properties: properties || {} },
        timeoutMs
      })
  );

  server.tool(
    "delete_instance",
    "Delete (Destroy) an Instance at the given Explorer path. Destructive operation: requires confirm=true.",
    {
      path: z.string().min(1).max(512).describe("Explorer path of the instance to destroy."),
      confirm: z.boolean().default(false).describe("Must be set to true to explicitly confirm deletion."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, confirm, sessionId, timeoutMs }) => {
      if (!confirm) {
        return errorResponse(
          "CONFIRMATION_REQUIRED",
          "delete_instance permanently destroys an instance and requires confirm=true."
        );
      }
      return dispatchToStudio(bridge, {
        sessionId,
        tool: "delete_instance",
        args: { path },
        timeoutMs
      });
    }
  );

  server.tool(
    "set_instance_property",
    "Set a property on a Roblox Instance at the given Explorer path. Supports primitives and typed Roblox values (Vector3, CFrame, Color3, UDim2, BrickColor, Enum, NumberRange).",
    {
      path: z.string().min(1).max(512).describe("Explorer path of the target instance."),
      property: z.string().min(1).max(128).describe("Property name to modify (e.g. 'Name', 'Position', 'Anchored', 'Color')."),
      value: z.unknown().describe("Value to assign. For Roblox datatypes use typed objects such as {type:'Vector3', x:0, y:10, z:0} or {type:'Color3', r:1, g:0, b:0}."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, property, value, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "set_instance_property",
        args: { path, property, value },
        timeoutMs
      })
  );

  server.tool(
    "get_script_errors",
    "Retrieve recent Luau script errors and stack traces captured by the Roblox Studio connector.",
    {
      limit: z.number().int().min(1).max(200).default(50),
      clear: z.boolean().default(false).describe("If true, clears the connector's error buffer after reading."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ limit, clear, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "get_script_errors",
        args: { limit, clear },
        timeoutMs
      })
  );

  server.tool(
    "get_output_logs",
    "Retrieve recent Roblox Studio Output logs captured by the connector via LogService.",
    {
      level: z.enum(["all", "output", "info", "warning", "error"]).default("all"),
      limit: z.number().int().min(1).max(500).default(100),
      clear: z.boolean().default(false).describe("If true, clears the connector's log buffer after reading."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ level, limit, clear, sessionId, timeoutMs }) =>
      dispatchToStudio(bridge, {
        sessionId,
        tool: "get_output_logs",
        args: { level, limit, clear },
        timeoutMs
      })
  );

  return server;
}

export async function handleMcpHttpRequest(req, res, { bridge, config, logger, parsedBody }) {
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

  const server = buildMcpServer({ bridge, config });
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
