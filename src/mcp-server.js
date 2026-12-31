import { randomBytes, webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { SERVICE_NAME, SERVICE_VERSION } from "./config.js";
import { BridgeError } from "./bridge/service.js";
import { renderMapSnapshotToPng, auditMapSnapshot } from "./renderer/map-renderer.js";
import {
  buildInsertAssetLuau,
  downloadAssetBuffer,
  inferFilenameAndMime,
  pollOpenCloudOperation,
  uploadAssetToOpenCloud
} from "./opencloud/assets.js";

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

  const openCloudConfigured = Boolean(
    config?.openCloudApiKey && (config?.creatorUserId || config?.creatorGroupId)
  );

  server.tool(
    "roblox_status",
    "Check Roblox MCP server health, durable bridge backend status, Open Cloud Assets readiness, and paired Roblox Studio sessions.",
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
            openCloudConfigured,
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
          openCloudConfigured,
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

  server.tool(
    "upload_and_insert_model",
    "Upload a 3D model (.glb/.fbx from Tripo 3D, Meshy, Blender, or any URL/base64) or image/decal directly to Roblox Open Cloud Assets API, wait for the official Roblox Asset ID, and automatically insert it into the active Roblox Studio scene via InsertService:LoadAsset without manual Asset Manager import. Tip: for .fbx/.glb files exported inside Blender MCP or a remote container, call create_asset_upload_slot instead so Blender Python can POST the raw file bytes directly without base64 bloat in chat.",
    {
      fileUrl: z.string().url().optional().describe("Direct HTTP/HTTPS download URL to the .glb, .fbx, .png, or .jpg asset file (e.g. from Tripo 3D or Meshy)."),
      base64Data: z.string().min(16).optional().describe("Alternative to fileUrl: raw base64-encoded file bytes (or data URI)."),
      name: z.string().min(1).max(50).describe("Display name for the uploaded Roblox asset and inserted Studio Model."),
      description: z.string().max(1000).optional().describe("Optional asset description."),
      assetType: z.enum(["Model", "Image", "Decal"]).default("Model").describe("Roblox Open Cloud assetType ('Model' for .glb/.fbx 3D meshes, 'Image' or 'Decal' for textures)."),
      filename: z.string().min(3).max(128).optional().describe("Optional filename with extension (e.g. 'sports_car.glb' or 'crate.fbx') used to infer MIME type."),
      insertIntoStudio: z.boolean().default(true).describe("When true and assetType='Model', automatically inserts the uploaded asset into Roblox Studio via InsertService:LoadAsset."),
      parentPath: z.string().min(1).max(512).default("Workspace").describe("Explorer parent path where the inserted model should be placed."),
      position: vector3Schema.optional().describe("Optional 3D world position {x, y, z} for the inserted model."),
      rotationDeg: vector3Schema.optional().describe("Optional 3D rotation in degrees {x, y, z}."),
      scale: z.number().positive().max(1000).optional().describe("Optional uniform scale factor via Model:ScaleTo(scale)."),
      anchor: z.boolean().default(true).describe("Anchor all BaseParts in the inserted model (default true)."),
      pollTimeoutMs: z.number().int().min(1000).max(45000).default(22000).describe("Max milliseconds to wait for Roblox Open Cloud processing before returning a pending operationPath."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({
      fileUrl,
      base64Data,
      name,
      description,
      assetType,
      filename,
      insertIntoStudio,
      parentPath,
      position,
      rotationDeg,
      scale,
      anchor,
      pollTimeoutMs,
      sessionId,
      timeoutMs
    }) => {
      if (!openCloudConfigured) {
        return errorResponse(
          "OPEN_CLOUD_NOT_CONFIGURED",
          "Roblox Open Cloud is not configured on the server. Set ROBLOX_OPEN_CLOUD_API_KEY and ROBLOX_CREATOR_USER_ID (or ROBLOX_CREATOR_GROUP_ID)."
        );
      }
      if (!fileUrl && !base64Data) {
        return errorResponse("INVALID_ARGUMENTS", "Provide either 'fileUrl' or 'base64Data'.");
      }

      try {
        let buffer;
        let headerMime = "";
        if (fileUrl) {
          const downloaded = await downloadAssetBuffer(fileUrl);
          buffer = downloaded.buffer;
          headerMime = downloaded.headerMime;
        } else {
          const match = base64Data.match(/^data:([^;]+);base64,(.+)$/s);
          const rawB64 = match ? match[2] : base64Data;
          if (match) headerMime = match[1].trim().toLowerCase();
          buffer = Buffer.from(rawB64, "base64");
          if (buffer.length === 0) {
            return errorResponse("INVALID_ARGUMENTS", "Decoded base64Data is empty.");
          }
        }

        const inferred = inferFilenameAndMime(
          filename ? `https://local.invalid/${filename}` : fileUrl,
          name,
          assetType,
          headerMime && headerMime !== "application/octet-stream" ? headerMime : ""
        );

        const upload = await uploadAssetToOpenCloud({
          apiKey: config.openCloudApiKey,
          creatorUserId: config.creatorUserId,
          creatorGroupId: config.creatorGroupId,
          assetType,
          displayName: name,
          description: description || "Uploaded via Roblox Studio MCP",
          buffer,
          filename: inferred.filename,
          mimeType: inferred.mimeType,
          pollTimeoutMs
        });

        if (!upload.done || !upload.assetId) {
          return okResponse({
            ok: true,
            tool: "upload_and_insert_model",
            pending: true,
            operationPath: upload.operationPath,
            assetType,
            name,
            filename: inferred.filename,
            mimeType: inferred.mimeType,
            bytes: buffer.length,
            hint: "Roblox Open Cloud is still processing this asset. Call check_asset_upload with this operationPath in a few seconds (with insertIntoStudio=true to auto-insert once ready)."
          });
        }

        let inserted = false;
        let studioSessionId = null;
        let studioResult = null;
        let studioError = null;

        if (insertIntoStudio && assetType === "Model") {
          const code = buildInsertAssetLuau({
            assetId: upload.assetId,
            parentPath,
            name,
            position: position ?? null,
            rotationDeg: rotationDeg ?? null,
            scale: scale ?? null,
            anchor
          });
          const outcome = await bridge.executeCommand({
            sessionId,
            tool: "execute_luau",
            args: { code },
            timeoutMs
          });
          studioSessionId = outcome.sessionId;
          if (outcome.ok) {
            inserted = true;
            studioResult = outcome.result;
          } else {
            studioError = outcome.error || "InsertService:LoadAsset failed in Roblox Studio.";
          }
        }

        return okResponse({
          ok: true,
          tool: "upload_and_insert_model",
          pending: false,
          assetId: upload.assetId,
          assetUrl: `https://create.roblox.com/store/asset/${upload.assetId}`,
          operationPath: upload.operationPath,
          assetType,
          name,
          filename: inferred.filename,
          mimeType: inferred.mimeType,
          bytes: buffer.length,
          inserted,
          studioSessionId,
          studioResult,
          ...(studioError ? { studioError } : {})
        });
      } catch (err) {
        if (err instanceof BridgeError) {
          return errorResponse(err.code, err.message);
        }
        return errorResponse("OPEN_CLOUD_UPLOAD_ERROR", err?.message || "Failed to upload or insert Roblox asset.");
      }
    }
  );

  server.tool(
    "insert_asset_id",
    "Insert an existing Roblox Model/MeshPart Asset ID directly into the active Roblox Studio scene via InsertService:LoadAsset, with optional position, rotation, scale, parentPath, and anchoring.",
    {
      assetId: z.union([z.string().min(1).max(32), z.number().int().positive()]).describe("Numeric Roblox Asset ID (e.g. '1234567890' or 'rbxassetid://1234567890')."),
      parentPath: z.string().min(1).max(512).default("Workspace").describe("Explorer parent path where the model should be placed."),
      name: z.string().min(1).max(128).optional().describe("Optional custom Name for the inserted instance."),
      position: vector3Schema.optional().describe("Optional 3D world position {x, y, z}."),
      rotationDeg: vector3Schema.optional().describe("Optional 3D rotation in degrees {x, y, z}."),
      scale: z.number().positive().max(1000).optional().describe("Optional uniform scale factor via Model:ScaleTo(scale)."),
      anchor: z.boolean().default(true).describe("Anchor all BaseParts in the inserted model (default true)."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ assetId, parentPath, name, position, rotationDeg, scale, anchor, sessionId, timeoutMs }) => {
      try {
        const code = buildInsertAssetLuau({
          assetId,
          parentPath,
          name: name || "",
          position: position ?? null,
          rotationDeg: rotationDeg ?? null,
          scale: scale ?? null,
          anchor
        });
        return dispatchToStudio(bridge, {
          sessionId,
          tool: "execute_luau",
          args: { code },
          timeoutMs
        });
      } catch (err) {
        return errorResponse("INVALID_ARGUMENTS", err?.message || "Invalid insert_asset_id arguments.");
      }
    }
  );

  server.tool(
    "check_asset_upload",
    "Check the status of a pending Roblox Open Cloud asset upload operationPath and optionally insert the finished Model into Roblox Studio once ready.",
    {
      operationPath: z.string().min(5).max(256).describe("Operation path returned by upload_and_insert_model (e.g. 'operations/<id>')."),
      insertIntoStudio: z.boolean().default(false).describe("If true and the operation finishes with an assetId, automatically insert it into Roblox Studio."),
      parentPath: z.string().min(1).max(512).default("Workspace").describe("Explorer parent path for auto-insert."),
      name: z.string().min(1).max(128).optional().describe("Optional custom Name for the inserted instance."),
      position: vector3Schema.optional().describe("Optional 3D world position {x, y, z}."),
      rotationDeg: vector3Schema.optional().describe("Optional 3D rotation in degrees {x, y, z}."),
      scale: z.number().positive().max(1000).optional().describe("Optional uniform scale factor."),
      anchor: z.boolean().default(true).describe("Anchor all BaseParts in the inserted model."),
      pollTimeoutMs: z.number().int().min(1000).max(45000).default(20000),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({
      operationPath,
      insertIntoStudio,
      parentPath,
      name,
      position,
      rotationDeg,
      scale,
      anchor,
      pollTimeoutMs,
      sessionId,
      timeoutMs
    }) => {
      if (!config?.openCloudApiKey) {
        return errorResponse(
          "OPEN_CLOUD_NOT_CONFIGURED",
          "ROBLOX_OPEN_CLOUD_API_KEY is not configured on the server."
        );
      }
      try {
        const result = await pollOpenCloudOperation({
          apiKey: config.openCloudApiKey,
          operationPath,
          pollTimeoutMs
        });

        if (!result.done || !result.assetId) {
          return okResponse({
            ok: true,
            tool: "check_asset_upload",
            done: false,
            operationPath: result.operationPath,
            assetId: null
          });
        }

        let inserted = false;
        let studioSessionId = null;
        let studioResult = null;
        let studioError = null;

        if (insertIntoStudio) {
          const code = buildInsertAssetLuau({
            assetId: result.assetId,
            parentPath,
            name: name || "",
            position: position ?? null,
            rotationDeg: rotationDeg ?? null,
            scale: scale ?? null,
            anchor
          });
          const outcome = await bridge.executeCommand({
            sessionId,
            tool: "execute_luau",
            args: { code },
            timeoutMs
          });
          studioSessionId = outcome.sessionId;
          if (outcome.ok) {
            inserted = true;
            studioResult = outcome.result;
          } else {
            studioError = outcome.error || "InsertService:LoadAsset failed in Roblox Studio.";
          }
        }

        return okResponse({
          ok: true,
          tool: "check_asset_upload",
          done: true,
          operationPath: result.operationPath,
          assetId: result.assetId,
          assetUrl: `https://create.roblox.com/store/asset/${result.assetId}`,
          inserted,
          studioSessionId,
          studioResult,
          ...(studioError ? { studioError } : {})
        });
      } catch (err) {
        if (err instanceof BridgeError) {
          return errorResponse(err.code, err.message);
        }
        return errorResponse("OPEN_CLOUD_POLL_ERROR", err?.message || "Failed to poll Roblox Open Cloud operation.");
      }
    }
  );

  server.tool(
    "create_asset_upload_slot",
    "Create a secure one-time HTTPS POST upload URL (valid 10 minutes, no API key exposed) so Blender MCP (execute_blender_code) or any local/container script can stream a raw .fbx/.glb/.png file directly to this bridge, which immediately uploads it to Roblox Open Cloud Assets API and auto-inserts it into Roblox Studio via InsertService:LoadAsset. Always prefer this over base64Data for Blender exports.",
    {
      name: z.string().min(1).max(50).describe("Display name for the Roblox asset and inserted Studio Model."),
      filename: z.string().min(3).max(128).describe("Filename with extension (e.g. 'Toyota_Avanza_MPV.fbx' or 'prop.glb')."),
      assetType: z.enum(["Model", "Image", "Decal"]).default("Model"),
      description: z.string().max(1000).optional(),
      insertIntoStudio: z.boolean().default(true).describe("Automatically insert the uploaded Model into Roblox Studio once Open Cloud finishes."),
      parentPath: z.string().min(1).max(512).default("Workspace").describe("Explorer parent path where the inserted model should be placed (e.g. 'ReplicatedStorage.VehicleTemplates' or 'Workspace')."),
      position: vector3Schema.optional(),
      rotationDeg: vector3Schema.optional(),
      scale: z.number().positive().max(1000).optional(),
      anchor: z.boolean().default(true),
      pollTimeoutMs: z.number().int().min(1000).max(45000).default(25000),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({
      name,
      filename,
      assetType,
      description,
      insertIntoStudio,
      parentPath,
      position,
      rotationDeg,
      scale,
      anchor,
      pollTimeoutMs,
      sessionId,
      timeoutMs
    }) => {
      if (!openCloudConfigured) {
        return errorResponse(
          "OPEN_CLOUD_NOT_CONFIGURED",
          "Roblox Open Cloud is not configured on the server. Set ROBLOX_OPEN_CLOUD_API_KEY and ROBLOX_CREATOR_USER_ID (or ROBLOX_CREATOR_GROUP_ID)."
        );
      }
      try {
        let baseUrl = config?.publicBaseUrl || "";
        if (!baseUrl) {
          const sessions = await bridge.listSessions().catch(() => []);
          const active = (sessionId ? sessions.find((s) => s.sessionId === sessionId) : null) || sessions[0];
          if (active?.bridgeUrl) baseUrl = active.bridgeUrl;
        }
        if (!baseUrl) {
          return errorResponse("PUBLIC_URL_UNAVAILABLE", "Cannot determine public bridge URL for upload slot.");
        }

        const inferred = inferFilenameAndMime(`https://local.invalid/${filename}`, name, assetType);
        const token = randomBytes(24).toString("hex");
        const ttlMs = 10 * 60 * 1000;

        await bridge.store.setJson(
          `upload_slot:${token}`,
          {
            name,
            filename: inferred.filename,
            mimeType: inferred.mimeType,
            assetType,
            description: description || "Uploaded via Roblox Studio MCP",
            insertIntoStudio,
            parentPath,
            position: position ?? null,
            rotationDeg: rotationDeg ?? null,
            scale: scale ?? null,
            anchor,
            pollTimeoutMs,
            sessionId: sessionId || null,
            timeoutMs: timeoutMs || null,
            createdAt: new Date().toISOString()
          },
          ttlMs
        );

        const uploadUrl = `${baseUrl.replace(/\/+$/, "")}/api/bridge/upload-asset?token=${token}`;
        return okResponse({
          ok: true,
          tool: "create_asset_upload_slot",
          uploadUrl,
          method: "POST",
          contentType: inferred.mimeType,
          filename: inferred.filename,
          assetType,
          parentPath,
          insertIntoStudio,
          expiresInSeconds: 600,
          pythonExample: `import urllib.request, json\nwith open("PATH_TO_FILE", "rb") as f:\n    req = urllib.request.Request("${uploadUrl}", data=f.read(), headers={"Content-Type": "${inferred.mimeType}"}, method="POST")\n    print(urllib.request.urlopen(req, timeout=60).read().decode())`
        });
      } catch (err) {
        return errorResponse("UPLOAD_SLOT_ERROR", err?.message || "Failed to create upload slot.");
      }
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
