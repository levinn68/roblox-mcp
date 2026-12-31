import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { SERVICE_NAME, SERVICE_VERSION } from "./config.js";
import { BridgeError } from "./bridge/service.js";
import { renderMapSnapshotToPng, auditMapSnapshot } from "./renderer/map-renderer.js";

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

const vector3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number()
});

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

function okImageResponse(base64Data, mimeType, summaryData) {
  return {
    content: [
      {
        type: "image",
        data: base64Data,
        mimeType: mimeType || "image/png"
      },
      {
        type: "text",
        text: JSON.stringify(summaryData, null, 2)
      }
    ]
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
    "Execute Luau code inside a paired Roblox Studio session. Destructive/privileged operation: requires confirm=true and plugin-side execution opt-in. Tip: after building or modifying 3D map geometry with Luau, call render_map_view and/or audit_map to visually inspect the result and catch floating, unanchored, or misaligned parts.",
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
    "Create a new Roblox Instance under a specified parent path with optional name and initial properties. After building or modifying map parts/models, call render_map_view and audit_map to visually verify placement, proportions, and anchoring.",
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

  server.tool(
    "render_map_view",
    "Render a visual 3D PNG image of the entire Roblox Studio map (or a specific Model/Folder) so the AI can directly see and self-inspect its own work like a human builder. Supports 'overview' (4-angle grid: Top-Down, Isometric SE, Isometric NW, Front), single angles ('top', 'isometric', 'front', 'side'), 'camera' (current Studio viewport camera), or 'custom' walkthrough views (specify cameraPosition + lookAt to inspect eye-level or close-up areas). Call this after creating or editing map geometry to visually verify layout, proportions, and alignment.",
    {
      view: z
        .enum(["overview", "top", "isometric", "front", "side", "camera", "custom"])
        .default("overview")
        .describe("Camera view mode. Use 'overview' to see the whole map from 4 angles at once, or 'custom' with cameraPosition + lookAt to fly/walk around the map."),
      rootPath: z
        .string()
        .min(1)
        .max(512)
        .default("Workspace")
        .describe("Explorer path to capture (default 'Workspace', or a specific model/folder like 'Workspace.House')."),
      cameraPosition: vector3Schema
        .optional()
        .describe("Required for view='custom': 3D camera eye coordinates {x, y, z}."),
      lookAt: vector3Schema
        .optional()
        .describe("Required for view='custom': 3D target point {x, y, z} to look at."),
      fov: z.number().min(20).max(110).optional().describe("Optional field of view in degrees (default 55-65)."),
      width: z.number().int().min(320).max(1200).optional().describe("Optional output image width in pixels."),
      height: z.number().int().min(240).max(900).optional().describe("Optional output image height in pixels."),
      maxParts: z.number().int().min(10).max(2500).default(1200).describe("Maximum BaseParts to capture (prioritizes largest structures first)."),
      includeAudit: z.boolean().default(true).describe("Include an automated spatial QA audit summary alongside the rendered image."),
      includeBase64: z.boolean().default(false).describe("When true, also embed the PNG base64 string inside the JSON text response as a fallback for clients that strip MCP image blocks."),
      syncStudioCamera: z.boolean().default(false).describe("When true with view='custom', also moves Roblox Studio's CurrentCamera to match."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({
      view,
      rootPath,
      cameraPosition,
      lookAt,
      fov,
      width,
      height,
      maxParts,
      includeAudit,
      includeBase64,
      syncStudioCamera,
      sessionId,
      timeoutMs
    }) => {
      if (view === "custom" && (!cameraPosition || !lookAt)) {
        return errorResponse(
          "INVALID_ARGUMENTS",
          "view='custom' requires both 'cameraPosition' ({x,y,z}) and 'lookAt' ({x,y,z})."
        );
      }

      try {
        if (syncStudioCamera && view === "custom" && cameraPosition && lookAt) {
          await bridge
            .executeCommand({
              sessionId,
              tool: "set_camera",
              args: { position: cameraPosition, lookAt, fov: fov ?? null },
              timeoutMs
            })
            .catch(() => {});
        }

        const outcome = await bridge.executeCommand({
          sessionId,
          tool: "capture_map_snapshot",
          args: { rootPath, maxParts },
          timeoutMs
        });

        if (!outcome.ok) {
          return errorResponse(
            "STUDIO_EXECUTION_ERROR",
            outcome.error || "Roblox Studio failed while capturing map snapshot.",
            {
              commandId: outcome.commandId,
              sessionId: outcome.sessionId,
              durationMs: outcome.durationMs
            }
          );
        }

        const snapshot = outcome.result || {};
        const rendered = renderMapSnapshotToPng(snapshot, {
          view,
          width,
          height,
          fov,
          cameraPosition: cameraPosition ? [cameraPosition.x, cameraPosition.y, cameraPosition.z] : undefined,
          lookAt: lookAt ? [lookAt.x, lookAt.y, lookAt.z] : undefined
        });

        const audit = includeAudit ? auditMapSnapshot(snapshot) : undefined;

        let storedRender = null;
        let imageUrl = null;
        try {
          storedRender = await bridge.storeRenderImage(rendered.buffer || Buffer.from(rendered.base64, "base64"), {
            meta: {
              sessionId: outcome.sessionId,
              view,
              rootPath: snapshot.rootPath || rootPath,
              width: rendered.width,
              height: rendered.height
            }
          });
          let baseUrl = config?.publicBaseUrl || "";
          if (!baseUrl) {
            const sessions = await bridge.listSessions().catch(() => []);
            const active = sessions.find((s) => s.sessionId === outcome.sessionId) || sessions[0];
            if (active?.bridgeUrl) baseUrl = active.bridgeUrl;
          }
          if (baseUrl) {
            imageUrl = `${baseUrl.replace(/\/+$/, "")}/api/bridge/render?id=${storedRender.renderId}`;
          }
        } catch {
          // Non-fatal: still return native MCP image block
        }

        return okImageResponse(rendered.base64, rendered.mimeType, {
          ok: true,
          tool: "render_map_view",
          sessionId: outcome.sessionId,
          view,
          rootPath: snapshot.rootPath || rootPath,
          image: {
            width: rendered.width,
            height: rendered.height,
            bytes: rendered.bytes,
            mimeType: rendered.mimeType,
            ...(storedRender ? { renderId: storedRender.renderId, expiresAt: storedRender.expiresAt } : {}),
            ...(imageUrl ? { url: imageUrl } : {}),
            ...(includeBase64 ? { base64: rendered.base64 } : {})
          },
          scene: {
            renderedParts: Array.isArray(snapshot.parts) ? snapshot.parts.length : 0,
            totalBaseParts: snapshot.totalBaseParts ?? 0,
            bounds: rendered.bounds,
            studioCamera: snapshot.camera || null
          },
          ...(audit
            ? {
                auditSummary: {
                  healthScore: audit.healthScore,
                  totalIssues: audit.totalIssues,
                  issueCounts: audit.issueCounts,
                  topIssues: audit.issues.slice(0, 8),
                  topModels: audit.topModels.slice(0, 12)
                }
              }
            : {})
        });
      } catch (err) {
        if (err instanceof BridgeError) {
          return errorResponse(err.code, err.message);
        }
        return errorResponse("INTERNAL_BRIDGE_ERROR", err?.message || "Unexpected error while rendering map view.");
      }
    }
  );

  server.tool(
    "audit_map",
    "Run an automated physical and spatial QA self-check on the Roblox Studio map. Detects unanchored parts (that would collapse on Play), floating parts without support, severe overlapping/Z-fighting parts, missing or obstructed SpawnLocations, and stray far-away parts. Returns a healthScore (0-100) and exact Explorer paths + coordinates so the AI can self-fix issues.",
    {
      rootPath: z.string().min(1).max(512).default("Workspace").describe("Explorer path to audit (default 'Workspace')."),
      maxParts: z.number().int().min(10).max(2500).default(1500),
      floatingThreshold: z.number().min(0.2).max(20).default(1.5).describe("Minimum gap in studs above ground/support to flag a part as floating."),
      strayDistance: z.number().min(50).max(10000).default(500).describe("Distance in studs from median map center beyond which parts are flagged as stray."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ rootPath, maxParts, floatingThreshold, strayDistance, sessionId, timeoutMs }) => {
      try {
        const outcome = await bridge.executeCommand({
          sessionId,
          tool: "capture_map_snapshot",
          args: { rootPath, maxParts },
          timeoutMs
        });
        if (!outcome.ok) {
          return errorResponse(
            "STUDIO_EXECUTION_ERROR",
            outcome.error || "Roblox Studio failed while capturing map snapshot for audit.",
            {
              commandId: outcome.commandId,
              sessionId: outcome.sessionId,
              durationMs: outcome.durationMs
            }
          );
        }
        const audit = auditMapSnapshot(outcome.result || {}, { floatingThreshold, strayDistance });
        return okResponse({
          ok: true,
          tool: "audit_map",
          sessionId: outcome.sessionId,
          durationMs: outcome.durationMs,
          ...audit
        });
      } catch (err) {
        if (err instanceof BridgeError) {
          return errorResponse(err.code, err.message);
        }
        return errorResponse("INTERNAL_BRIDGE_ERROR", err?.message || "Unexpected error while auditing map.");
      }
    }
  );

  server.tool(
    "set_camera",
    "Move Roblox Studio's CurrentCamera to a specific 3D position/lookAt target or automatically frame an Explorer Instance/Model so the user and 'camera' view can inspect that exact area.",
    {
      position: vector3Schema.optional().describe("Camera 3D position {x, y, z}."),
      lookAt: vector3Schema.optional().describe("Target 3D point {x, y, z} to look at."),
      focusPath: z.string().min(1).max(512).optional().describe("Optional Explorer path of a Part/Model/Folder to automatically frame in Studio's camera."),
      distance: z.number().min(2).max(2000).optional().describe("Optional camera distance multiplier/override when using focusPath."),
      fov: z.number().min(20).max(110).optional().describe("Optional FieldOfView in degrees."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ position, lookAt, focusPath, distance, fov, sessionId, timeoutMs }) => {
      if (!focusPath && (!position || !lookAt)) {
        return errorResponse(
          "INVALID_ARGUMENTS",
          "Provide either 'focusPath' or both 'position' and 'lookAt'."
        );
      }
      return dispatchToStudio(bridge, {
        sessionId,
        tool: "set_camera",
        args: {
          position: position ?? null,
          lookAt: lookAt ?? null,
          focusPath: focusPath ?? null,
          distance: distance ?? null,
          fov: fov ?? null
        },
        timeoutMs
      });
    }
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
