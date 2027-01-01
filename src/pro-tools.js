import { z } from "zod";
import { inferFilenameAndMime, uploadAssetToOpenCloud } from "./opencloud/assets.js";
import { renderMapSnapshotToPng } from "./renderer/map-renderer.js";

const sessionIdSchema = z.string().min(4).max(80).optional();
const timeoutMsSchema = z.number().int().min(1000).max(25000).optional();
const vec3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number()
});

function okResponse(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]
  };
}

function errorResponse(code, message, details = undefined) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, null, 2)
      }
    ]
  };
}

function luauStr(value) {
  return JSON.stringify(String(value ?? ""));
}

const RESOLVE_HELPER_LUAU = `
local HttpService = game:GetService("HttpService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local function __resolvePath(pathStr)
  if pathStr == "" or pathStr == "game" then return game end
  local parts = string.split(pathStr, ".")
  local startIdx = (parts[1] == "game") and 2 or 1
  local cur = game
  for i = startIdx, #parts do
    local seg = parts[i]
    if seg ~= "" then
      if cur == game then
        local ok, svc = pcall(function() return game:GetService(seg) end)
        cur = (ok and svc) or game:FindFirstChild(seg)
      else
        cur = cur:FindFirstChild(seg)
      end
      if not cur then return nil, "Not found: " .. pathStr .. " (at " .. seg .. ")" end
    end
  end
  return cur, nil
end
`;

async function runLuau(bridge, { code, sessionId, timeoutMs = 20000 }) {
  const res = await bridge.executeCommand({
    sessionId,
    tool: "execute_luau",
    args: { code },
    timeoutMs
  });
  if (!res.ok) {
    throw new Error(res.error || "Studio execute_luau failed");
  }
  const raw = res.result?.returns?.[0] ?? res.result;
  if (typeof raw === "string") {
    try {
      return { parsed: JSON.parse(raw), sessionId: res.session?.sessionId || sessionId || null };
    } catch {
      return { parsed: raw, sessionId: res.session?.sessionId || sessionId || null };
    }
  }
  return { parsed: raw, sessionId: res.session?.sessionId || sessionId || null };
}

export function attachProTools(server, { bridge, config }) {
  const openCloudConfigured = Boolean(
    config?.openCloudApiKey && (config?.creatorUserId || config?.creatorGroupId)
  );

  // 1. grep_scripts
  server.tool(
    "grep_scripts",
    "Search text or Lua pattern across all Script, LocalScript, and ModuleScript instances in Roblox Studio (Ctrl+Shift+F across the entire project).",
    {
      query: z.string().min(1).max(300).describe("Text or Lua pattern to search for."),
      scope: z.string().default("game").describe("Root Explorer path to search (e.g. 'game', 'ServerScriptService', 'ReplicatedStorage')."),
      caseSensitive: z.boolean().default(false),
      usePattern: z.boolean().default(false).describe("Treat query as Lua pattern instead of plain text."),
      maxMatches: z.number().int().min(1).max(200).default(60),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ query, scope, caseSensitive, usePattern, maxMatches, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local root, err = __resolvePath(${luauStr(scope)})
if not root then error(err) end
local q = ${luauStr(query)}
local caseSens = ${caseSensitive ? "true" : "false"}
local usePat = ${usePattern ? "true" : "false"}
local maxM = ${maxMatches}
local needle = caseSens and q or string.lower(q)
local matches = {}
local scanned = 0
local targets = (root == game) and {
  game:GetService("Workspace"),
  game:GetService("ReplicatedStorage"),
  game:GetService("ReplicatedFirst"),
  game:GetService("ServerScriptService"),
  game:GetService("ServerStorage"),
  game:GetService("StarterGui"),
  game:GetService("StarterPack"),
  game:GetService("StarterPlayer"),
} or { root }
for _, container in ipairs(targets) do
  if container then
    local list = container:GetDescendants()
    table.insert(list, 1, container)
    for _, inst in ipairs(list) do
      if #matches >= maxM then break end
      if inst:IsA("LuaSourceContainer") then
        scanned += 1
        local okSrc, src = pcall(function() return inst.Source end)
        if okSrc and type(src) == "string" then
          local lines = string.split(src, "\\n")
          for idx, line in ipairs(lines) do
            if #matches >= maxM then break end
            local hay = caseSens and line or string.lower(line)
            local s = string.find(hay, needle, 1, not usePat)
            if s then
              table.insert(matches, {
                path = inst:GetFullName(),
                className = inst.ClassName,
                line = idx,
                text = string.sub(line, 1, 220)
              })
            end
          end
        end
      end
    end
  end
end
return HttpService:JSONEncode({ ok = true, scope = ${luauStr(scope)}, query = q, scannedScripts = scanned, matchCount = #matches, truncated = #matches >= maxM, matches = matches })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("GREP_SCRIPTS_ERROR", err?.message || "Failed to grep scripts.");
      }
    }
  );

  // 2. get_project_overview
  server.tool(
    "get_project_overview",
    "Return a 1-call overview of the entire Roblox Studio project: Explorer tree up to maxDepth, every script with line counts, and all RemoteEvents/RemoteFunctions.",
    {
      maxDepth: z.number().int().min(1).max(5).default(3),
      maxNodesPerService: z.number().int().min(10).max(200).default(60),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ maxDepth, maxNodesPerService, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local services = { "Workspace", "ReplicatedStorage", "ReplicatedFirst", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer", "Lighting", "SoundService" }
local maxD = ${maxDepth}
local maxPer = ${maxNodesPerService}
local tree = {}
local scripts = {}
local remotes = {}
local function walk(inst, depth, countRef)
  if depth > maxD or countRef.n >= maxPer then return nil end
  countRef.n += 1
  local children = inst:GetChildren()
  local node = { name = inst.Name, className = inst.ClassName, childCount = #children }
  if depth < maxD and #children > 0 then
    local sub = {}
    for _, c in ipairs(children) do
      if countRef.n >= maxPer then break end
      local childNode = walk(c, depth + 1, countRef)
      if childNode then table.insert(sub, childNode) end
    end
    node.children = sub
  end
  return node
end
for _, sName in ipairs(services) do
  local okS, svc = pcall(function() return game:GetService(sName) end)
  if okS and svc then
    local ref = { n = 0 }
    tree[sName] = walk(svc, 1, ref)
    for _, d in ipairs(svc:GetDescendants()) do
      if d:IsA("LuaSourceContainer") then
        local okSrc, src = pcall(function() return d.Source end)
        local lineCount = okSrc and type(src) == "string" and #string.split(src, "\\n") or 0
        table.insert(scripts, { path = d:GetFullName(), className = d.ClassName, lines = lineCount })
      elseif d:IsA("RemoteEvent") or d:IsA("RemoteFunction") or d:IsA("BindableEvent") or d:IsA("BindableFunction") then
        table.insert(remotes, { path = d:GetFullName(), className = d.ClassName })
      end
    end
  end
end
return HttpService:JSONEncode({ ok = true, placeName = game.Name, placeId = game.PlaceId, scriptCount = #scripts, remoteCount = #remotes, scripts = scripts, remotes = remotes, tree = tree })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("PROJECT_OVERVIEW_ERROR", err?.message || "Failed to get project overview.");
      }
    }
  );

  // 3. batch_operations
  server.tool(
    "batch_operations",
    "Execute multiple Studio operations (create_instance, set_property, delete_instance, move_instance, script_replace) in a single round-trip wrapped in one ChangeHistoryService Undo checkpoint (Ctrl+Z).",
    {
      waypointName: z.string().default("Roblox MCP Batch"),
      operations: z.array(z.object({
        op: z.enum(["create_instance", "set_property", "delete_instance", "move_instance", "script_replace"]),
        path: z.string().optional(),
        parentPath: z.string().optional(),
        className: z.string().optional(),
        name: z.string().optional(),
        property: z.string().optional(),
        value: z.any().optional(),
        properties: z.record(z.any()).optional(),
        source: z.string().optional()
      })).min(1).max(100),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ waypointName, operations, sessionId, timeoutMs }) => {
      try {
        const opsJson = JSON.stringify(operations);
        const code = `${RESOLVE_HELPER_LUAU}
local ops = HttpService:JSONDecode(${luauStr(opsJson)})
local function __toVal(v)
  if type(v) ~= "table" then return v end
  if v.type == "Vector3" then return Vector3.new(v.x or 0, v.y or 0, v.z or 0)
  elseif v.type == "Color3" then return v.fromRGB and Color3.fromRGB(v.r or 0, v.g or 0, v.b or 0) or Color3.new(v.r or 0, v.g or 0, v.b or 0)
  elseif v.type == "UDim2" then return UDim2.new(v.xScale or 0, v.xOffset or 0, v.yScale or 0, v.yOffset or 0)
  elseif v.type == "Enum" then return Enum[v.enumType][v.name]
  elseif v.type == "BrickColor" then return BrickColor.new(v.name or "Medium stone grey")
  end
  return v
end
pcall(function() ChangeHistoryService:SetWaypoint(${luauStr(waypointName + " (Before)")}) end)
local results = {}
local okCount = 0
for i, item in ipairs(ops) do
  local okOp, resOrErr = pcall(function()
    if item.op == "create_instance" then
      local parent, perr = __resolvePath(item.parentPath or "Workspace")
      if not parent then error(perr) end
      local inst = Instance.new(item.className or "Part")
      if item.name then inst.Name = item.name end
      if type(item.properties) == "table" then
        for k, v in pairs(item.properties) do inst[k] = __toVal(v) end
      end
      inst.Parent = parent
      return inst:GetFullName()
    elseif item.op == "set_property" then
      local target, terr = __resolvePath(item.path or "")
      if not target then error(terr) end
      if type(item.properties) == "table" then
        for k, v in pairs(item.properties) do target[k] = __toVal(v) end
      elseif item.property then
        target[item.property] = __toVal(item.value)
      end
      return target:GetFullName()
    elseif item.op == "delete_instance" then
      local target, terr = __resolvePath(item.path or "")
      if not target then error(terr) end
      local full = target:GetFullName()
      target:Destroy()
      return full
    elseif item.op == "move_instance" then
      local target, terr = __resolvePath(item.path or "")
      local parent, perr = __resolvePath(item.parentPath or "")
      if not target then error(terr) end
      if not parent then error(perr) end
      target.Parent = parent
      return target:GetFullName()
    elseif item.op == "script_replace" then
      local target, terr = __resolvePath(item.path or "")
      if not target or not target:IsA("LuaSourceContainer") then error(terr or "Not a script") end
      target.Source = tostring(item.source or "")
      return target:GetFullName()
    else
      error("Unsupported op: " .. tostring(item.op))
    end
  end)
  if okOp then okCount += 1 end
  table.insert(results, { index = i, op = item.op, ok = okOp, result = okOp and resOrErr or nil, error = (not okOp) and tostring(resOrErr) or nil })
end
pcall(function() ChangeHistoryService:SetWaypoint(${luauStr(waypointName + " (After)")}) end)
return HttpService:JSONEncode({ ok = okCount == #ops, total = #ops, succeeded = okCount, failed = #ops - okCount, results = results })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("BATCH_OPERATIONS_ERROR", err?.message || "Failed to execute batch operations.");
      }
    }
  );

  // 4. run_playtest_check
  server.tool(
    "run_playtest_check",
    "Run a quick syntax & runtime diagnostic check across scripts (compiles all ModuleScripts/Scripts with loadstring and optionally triggers a brief Studio Run/Stop test) and returns all errors and warnings.",
    {
      compileCheckAllScripts: z.boolean().default(true).describe("Verify Luau syntax of every script in the project via loadstring."),
      runStudioPlay: z.boolean().default(false).describe("Also trigger Studio Run/Stop playtest and collect Output logs."),
      durationSec: z.number().min(1).max(12).default(3),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ compileCheckAllScripts, runStudioPlay, durationSec, sessionId, timeoutMs }) => {
      try {
        let compileReport = null;
        if (compileCheckAllScripts) {
          const code = `${RESOLVE_HELPER_LUAU}
local containers = { game:GetService("Workspace"), game:GetService("ReplicatedStorage"), game:GetService("ReplicatedFirst"), game:GetService("ServerScriptService"), game:GetService("ServerStorage"), game:GetService("StarterGui"), game:GetService("StarterPlayer") }
local total = 0
local errors = {}
for _, c in ipairs(containers) do
  if c then
    for _, d in ipairs(c:GetDescendants()) do
      if d:IsA("LuaSourceContainer") then
        total += 1
        local okSrc, src = pcall(function() return d.Source end)
        if okSrc and type(src) == "string" then
          local fn, cerr = loadstring(src, d:GetFullName())
          if not fn then
            table.insert(errors, { path = d:GetFullName(), className = d.ClassName, error = tostring(cerr) })
          end
        end
      end
    end
  end
end
return HttpService:JSONEncode({ totalScriptsChecked = total, syntaxErrorCount = #errors, syntaxErrors = errors })`;
          const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
          compileReport = parsed;
        }

        let playReport = null;
        if (runStudioPlay) {
          await bridge.executeCommand({ sessionId, tool: "start_stop_play", args: { action: "start" }, timeoutMs: 10000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, Math.round(durationSec * 1000)));
          const [errsRes, logsRes] = await Promise.all([
            bridge.executeCommand({ sessionId, tool: "get_script_errors", args: { limit: 30 }, timeoutMs: 10000 }).catch(() => null),
            bridge.executeCommand({ sessionId, tool: "get_output_logs", args: { limit: 40 }, timeoutMs: 10000 }).catch(() => null)
          ]);
          await bridge.executeCommand({ sessionId, tool: "start_stop_play", args: { action: "stop" }, timeoutMs: 10000 }).catch(() => {});
          playReport = {
            durationSec,
            scriptErrors: errsRes?.result || null,
            outputLogs: logsRes?.result || null
          };
        }

        return okResponse({
          ok: true,
          tool: "run_playtest_check",
          compileReport,
          playReport
        });
      } catch (err) {
        return errorResponse("PLAYTEST_CHECK_ERROR", err?.message || "Failed to run playtest check.");
      }
    }
  );

  // 5. apply_pbr_or_decal
  server.tool(
    "apply_pbr_or_decal",
    "Upload a 2D image/texture (from sourceUrl or base64Data, or existing assetId) to Roblox Open Cloud and automatically apply it as a Decal, Texture, or SurfaceAppearance (ColorMap/RoughnessMap/NormalMap/MetalnessMap) on a target part/mesh in Studio.",
    {
      targetPath: z.string().min(1).describe("Explorer path of the target BasePart or MeshPart."),
      mode: z.enum(["Decal", "Texture", "SurfaceAppearance"]).default("Decal"),
      name: z.string().min(1).max(50).default("AppliedTexture"),
      face: z.enum(["Front", "Back", "Top", "Bottom", "Left", "Right"]).default("Front"),
      sourceUrl: z.string().url().optional(),
      base64Data: z.string().optional(),
      assetId: z.union([z.string(), z.number()]).optional().describe("Skip upload if you already have a Roblox Image/Decal Asset ID."),
      pbrSlot: z.enum(["ColorMap", "RoughnessMap", "NormalMap", "MetalnessMap"]).default("ColorMap"),
      studsPerTileU: z.number().positive().optional(),
      studsPerTileV: z.number().positive().optional(),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ targetPath, mode, name, face, sourceUrl, base64Data, assetId, pbrSlot, studsPerTileU, studsPerTileV, sessionId, timeoutMs }) => {
      try {
        let finalAssetId = assetId ? String(assetId).replace(/[^0-9]/g, "") : "";
        let uploadMeta = null;
        if (!finalAssetId) {
          if (!openCloudConfigured) {
            return errorResponse("OPEN_CLOUD_NOT_CONFIGURED", "Open Cloud is not configured on the server.");
          }
          let fileBuffer;
          if (sourceUrl) {
            const resp = await fetch(sourceUrl);
            if (!resp.ok) throw new Error(`Failed to fetch texture URL: HTTP ${resp.status}`);
            fileBuffer = Buffer.from(await resp.arrayBuffer());
          } else if (base64Data) {
            fileBuffer = Buffer.from(base64Data.replace(/^data:[^;]+;base64,/, ""), "base64");
          } else {
            return errorResponse("MISSING_TEXTURE_SOURCE", "Provide assetId, sourceUrl, or base64Data.");
          }
          const inferred = inferFilenameAndMime(sourceUrl || `${name}.png`, name, "Image");
          uploadMeta = await uploadAssetToOpenCloud({
            apiKey: config.openCloudApiKey,
            creatorUserId: config.creatorUserId,
            creatorGroupId: config.creatorGroupId,
            assetType: "Image",
            displayName: name,
            description: "Uploaded via Roblox MCP apply_pbr_or_decal",
            buffer: fileBuffer,
            filename: inferred.filename,
            mimeType: inferred.mimeType,
            pollTimeoutMs: 25000
          });
          if (!uploadMeta.assetId) {
            return okResponse({ ok: true, pending: true, operationPath: uploadMeta.operationPath, message: "Upload still processing; call check_asset_upload then pass assetId." });
          }
          finalAssetId = String(uploadMeta.assetId);
        }

        const rbxUrl = `rbxassetid://${finalAssetId}`;
        const code = `${RESOLVE_HELPER_LUAU}
local target, err = __resolvePath(${luauStr(targetPath)})
if not target then error(err) end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: apply_pbr_or_decal") end)
local created
if ${luauStr(mode)} == "SurfaceAppearance" then
  created = target:FindFirstChildOfClass("SurfaceAppearance") or Instance.new("SurfaceAppearance")
  created.Name = ${luauStr(name)}
  created[${luauStr(pbrSlot)}] = ${luauStr(rbxUrl)}
  created.Parent = target
elseif ${luauStr(mode)} == "Texture" then
  created = Instance.new("Texture")
  created.Name = ${luauStr(name)}
  created.Texture = ${luauStr(rbxUrl)}
  created.Face = Enum.NormalId[${luauStr(face)}]
  ${studsPerTileU ? `created.StudsPerTileU = ${studsPerTileU}` : ""}
  ${studsPerTileV ? `created.StudsPerTileV = ${studsPerTileV}` : ""}
  created.Parent = target
else
  created = Instance.new("Decal")
  created.Name = ${luauStr(name)}
  created.Texture = ${luauStr(rbxUrl)}
  created.Face = Enum.NormalId[${luauStr(face)}]
  created.Parent = target
end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: apply_pbr_or_decal done") end)
return HttpService:JSONEncode({ ok = true, applied = created:GetFullName(), className = created.ClassName, assetId = ${luauStr(finalAssetId)}, rbxUrl = ${luauStr(rbxUrl)} })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("APPLY_TEXTURE_ERROR", err?.message || "Failed to apply texture/decal.");
      }
    }
  );

  // 6. snap_and_place_model
  server.tool(
    "snap_and_place_model",
    "Measure a Model or BasePart bounding box, optionally scale it to targetLengthStuds, raycast down to the ground/road at (x, z), and place it flush on the surface with exact yaw rotation (never floating or sunken).",
    {
      path: z.string().min(1).describe("Explorer path of the Model or BasePart."),
      x: z.number(),
      z: z.number(),
      rayStartY: z.number().default(500),
      yOffset: z.number().default(0),
      rotationYDeg: z.number().default(0),
      targetLengthStuds: z.number().positive().max(2000).optional().describe("Optional target longest horizontal dimension in studs (e.g. ~16 for a 4.5m car)."),
      anchor: z.boolean().optional(),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ path, x, z: zCoord, rayStartY, yOffset, rotationYDeg, targetLengthStuds, anchor, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local inst, err = __resolvePath(${luauStr(path)})
if not inst then error(err) end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: snap_and_place_model") end)
${targetLengthStuds ? `
if inst:IsA("Model") then
  local _, sz = inst:GetBoundingBox()
  local horiz = math.max(sz.X, sz.Z)
  if horiz > 0.01 then
    pcall(function() inst:ScaleTo(inst:GetScale() * (${targetLengthStuds} / horiz)) end)
  end
elseif inst:IsA("BasePart") then
  local horiz = math.max(inst.Size.X, inst.Size.Z)
  if horiz > 0.01 then inst.Size = inst.Size * (${targetLengthStuds} / horiz) end
end
` : ""}
local params = RaycastParams.new()
params.FilterType = Enum.RaycastFilterType.Exclude
params.FilterDescendantsInstances = { inst }
local hit = workspace:Raycast(Vector3.new(${x}, ${rayStartY}, ${zCoord}), Vector3.new(0, -2000, 0), params)
local groundY = hit and hit.Position.Y or 0
local rotCF = CFrame.Angles(0, math.rad(${rotationYDeg}), 0)
if inst:IsA("Model") then
  local bbCF, bbSize = inst:GetBoundingBox()
  local pivot = inst:GetPivot()
  local bottomOffset = pivot.Position.Y - (bbCF.Position.Y - bbSize.Y * 0.5)
  local targetY = groundY + bottomOffset + ${yOffset}
  inst:PivotTo(CFrame.new(${x}, targetY, ${zCoord}) * rotCF)
  ${anchor !== undefined ? `for _, d in ipairs(inst:GetDescendants()) do if d:IsA("BasePart") then d.Anchored = ${anchor ? "true" : "false"} end end` : ""}
  local newCF, newSize = inst:GetBoundingBox()
  pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: snap_and_place_model done") end)
  return HttpService:JSONEncode({ ok = true, path = inst:GetFullName(), groundY = groundY, hitInstance = hit and hit.Instance:GetFullName() or nil, center = { newCF.Position.X, newCF.Position.Y, newCF.Position.Z }, size = { newSize.X, newSize.Y, newSize.Z } })
elseif inst:IsA("BasePart") then
  local targetY = groundY + inst.Size.Y * 0.5 + ${yOffset}
  inst.CFrame = CFrame.new(${x}, targetY, ${zCoord}) * rotCF
  ${anchor !== undefined ? `inst.Anchored = ${anchor ? "true" : "false"}` : ""}
  pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: snap_and_place_model done") end)
  return HttpService:JSONEncode({ ok = true, path = inst:GetFullName(), groundY = groundY, hitInstance = hit and hit.Instance:GetFullName() or nil, position = { inst.Position.X, inst.Position.Y, inst.Position.Z }, size = { inst.Size.X, inst.Size.Y, inst.Size.Z } })
else
  error("Target must be a Model or BasePart")
end`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("SNAP_PLACE_ERROR", err?.message || "Failed to snap and place model.");
      }
    }
  );

  // 7. place_along_path (line + scatter)
  server.tool(
    "place_along_path",
    "Clone a template Model/BasePart along a line (e.g. streetlights, trees, barriers, parked cars on both sides of a road) OR scatter naturally inside a rectangular area, auto-snapping every clone to the ground inside one Undo checkpoint.",
    {
      templatePath: z.string().min(1).describe("Explorer path of template Model/BasePart to clone."),
      parentPath: z.string().default("Workspace").describe("Destination Folder/Model path (created under Workspace if simple name)."),
      mode: z.enum(["line", "scatter"]).default("line"),
      startPos: vec3Schema.optional().describe("Required for mode='line'."),
      endPos: vec3Schema.optional().describe("Required for mode='line'."),
      spacingStuds: z.number().positive().default(30).describe("Distance between clones in mode='line'."),
      sideOffsetStuds: z.number().default(0).describe("Lateral offset from the line (e.g. 14 studs for road curb)."),
      bothSides: z.boolean().default(false).describe("Place on both left and right sides of the line."),
      center: vec3Schema.optional().describe("Required for mode='scatter'."),
      sizeX: z.number().positive().default(100),
      sizeZ: z.number().positive().default(100),
      count: z.number().int().min(1).max(80).default(15),
      randomRotationY: z.boolean().default(false),
      scaleMin: z.number().positive().default(1),
      scaleMax: z.number().positive().default(1),
      namePrefix: z.string().optional(),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async (args) => {
      try {
        const cfgJson = JSON.stringify(args);
        const code = `${RESOLVE_HELPER_LUAU}
local cfg = HttpService:JSONDecode(${luauStr(cfgJson)})
local tpl, err = __resolvePath(cfg.templatePath)
if not tpl then error(err) end
local parent = __resolvePath(cfg.parentPath)
if not parent then
  parent = Instance.new("Folder")
  parent.Name = cfg.parentPath
  parent.Parent = workspace
end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: place_along_path") end)
local created = {}
local function placeClone(x, z, yawRad, idx)
  local clone = tpl:Clone()
  clone.Name = (cfg.namePrefix or tpl.Name) .. "_" .. tostring(idx)
  clone.Parent = parent
  local scaleF = cfg.scaleMin + math.random() * math.max(0, cfg.scaleMax - cfg.scaleMin)
  if math.abs(scaleF - 1) > 0.001 and clone:IsA("Model") then
    pcall(function() clone:ScaleTo(clone:GetScale() * scaleF) end)
  end
  local params = RaycastParams.new()
  params.FilterType = Enum.RaycastFilterType.Exclude
  params.FilterDescendantsInstances = { clone }
  local hit = workspace:Raycast(Vector3.new(x, 500, z), Vector3.new(0, -2000, 0), params)
  local gy = hit and hit.Position.Y or 0
  local rcf = CFrame.Angles(0, yawRad, 0)
  if clone:IsA("Model") then
    local bbCF, bbSize = clone:GetBoundingBox()
    local pivot = clone:GetPivot()
    local bottomOffset = pivot.Position.Y - (bbCF.Position.Y - bbSize.Y * 0.5)
    clone:PivotTo(CFrame.new(x, gy + bottomOffset, z) * rcf)
  elseif clone:IsA("BasePart") then
    clone.CFrame = CFrame.new(x, gy + clone.Size.Y * 0.5, z) * rcf
  end
  table.insert(created, clone:GetFullName())
end
local idx = 0
if cfg.mode == "line" then
  local a = Vector3.new(cfg.startPos.x, 0, cfg.startPos.z)
  local b = Vector3.new(cfg.endPos.x, 0, cfg.endPos.z)
  local diff = b - a
  local dist = diff.Magnitude
  local dir = dist > 0.01 and diff.Unit or Vector3.new(0, 0, -1)
  local right = Vector3.new(-dir.Z, 0, dir.X)
  local baseYaw = math.atan2(-dir.X, -dir.Z)
  local steps = math.min(80, math.floor(dist / math.max(1, cfg.spacingStuds)))
  local sides = cfg.bothSides and { -1, 1 } or { 1 }
  for s = 0, steps do
    local p = a + dir * (s * cfg.spacingStuds)
    for _, side in ipairs(sides) do
      if idx >= 80 then break end
      idx += 1
      local pos = p + right * (cfg.sideOffsetStuds * side)
      local yaw = cfg.randomRotationY and (math.random() * math.pi * 2) or (baseYaw + (side < 0 and math.pi or 0))
      placeClone(pos.X, pos.Z, yaw, idx)
    end
  end
else
  local cx = cfg.center and cfg.center.x or 0
  local cz = cfg.center and cfg.center.z or 0
  for i = 1, math.min(80, cfg.count or 15) do
    idx += 1
    local rx = cx + (math.random() - 0.5) * (cfg.sizeX or 100)
    local rz = cz + (math.random() - 0.5) * (cfg.sizeZ or 100)
    local yaw = cfg.randomRotationY and (math.random() * math.pi * 2) or 0
    placeClone(rx, rz, yaw, idx)
  end
end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: place_along_path done") end)
return HttpService:JSONEncode({ ok = true, mode = cfg.mode, placedCount = #created, parent = parent:GetFullName(), created = created })`;
        const { parsed } = await runLuau(bridge, { code, sessionId: args.sessionId, timeoutMs: args.timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("PLACE_ALONG_PATH_ERROR", err?.message || "Failed to place models along path.");
      }
    }
  );

  // 8. weld_and_rig_vehicle
  server.tool(
    "weld_and_rig_vehicle",
    "Auto-rig a 3D Blender car Model in Studio: sets/creates a Chassis PrimaryPart hitbox, adds WeldConstraints to all body meshes, configures Massless/Anchored, adds a tuned VehicleSeat in the cabin, and optionally moves it into ReplicatedStorage.VehicleTemplates.",
    {
      modelPath: z.string().min(1).describe("Explorer path of the car Model."),
      targetLengthStuds: z.number().positive().max(100).optional().describe("Optional real-world length scale in studs (e.g. 16 for ~4.5m car)."),
      maxSpeed: z.number().positive().default(75),
      torque: z.number().positive().default(25),
      turnSpeed: z.number().positive().default(1.2),
      moveToPath: z.string().optional().describe("Optional destination parent (e.g. 'ReplicatedStorage.VehicleTemplates')."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ modelPath, targetLengthStuds, maxSpeed, torque, turnSpeed, moveToPath, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local model, err = __resolvePath(${luauStr(modelPath)})
if not model or not model:IsA("Model") then error(err or "Target must be a Model") end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: weld_and_rig_vehicle") end)
${targetLengthStuds ? `
local _, s0 = model:GetBoundingBox()
local horiz = math.max(s0.X, s0.Z)
if horiz > 0.01 then pcall(function() model:ScaleTo(model:GetScale() * (${targetLengthStuds} / horiz)) end) end
` : ""}
local bbCF, bbSize = model:GetBoundingBox()
local chassis = model:FindFirstChild("Chassis")
if not chassis or not chassis:IsA("BasePart") then
  chassis = Instance.new("Part")
  chassis.Name = "Chassis"
  chassis.Size = Vector3.new(bbSize.X * 0.9, math.max(1.2, bbSize.Y * 0.35), bbSize.Z * 0.92)
  chassis.CFrame = CFrame.new(bbCF.Position.X, bbCF.Position.Y - bbSize.Y * 0.25, bbCF.Position.Z)
  chassis.Transparency = 1
  chassis.CanCollide = true
  chassis.Anchored = false
  chassis.Parent = model
end
model.PrimaryPart = chassis
local seat = model:FindFirstChildWhichIsA("VehicleSeat", true)
if not seat then
  seat = Instance.new("VehicleSeat")
  seat.Name = "DriveSeat"
  seat.Size = Vector3.new(2, 1, 2)
  seat.CFrame = CFrame.new(bbCF.Position.X, bbCF.Position.Y - bbSize.Y * 0.1, bbCF.Position.Z)
  seat.Transparency = 1
  seat.CanCollide = false
  seat.Anchored = false
  seat.Parent = model
end
seat.MaxSpeed = ${maxSpeed}
seat.Torque = ${torque}
seat.TurnSpeed = ${turnSpeed}
local welded = 0
for _, d in ipairs(model:GetDescendants()) do
  if d:IsA("BasePart") and d ~= chassis then
    d.Anchored = false
    if d ~= seat then d.Massless = true end
    local w = Instance.new("WeldConstraint")
    w.Part0 = chassis
    w.Part1 = d
    w.Parent = chassis
    welded += 1
  end
end
${moveToPath ? `
local dest = __resolvePath(${luauStr(moveToPath)})
if not dest then
  local parts = string.split(${luauStr(moveToPath)}, ".")
  local cur = game:GetService(parts[1])
  for i = 2, #parts do
    local nxt = cur:FindFirstChild(parts[i])
    if not nxt then nxt = Instance.new("Folder"); nxt.Name = parts[i]; nxt.Parent = cur end
    cur = nxt
  end
  dest = cur
end
model.Parent = dest
` : ""}
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: weld_and_rig_vehicle done") end)
return HttpService:JSONEncode({ ok = true, model = model:GetFullName(), primaryPart = chassis:GetFullName(), driveSeat = seat:GetFullName(), weldedParts = welded, boundingBoxStuds = { bbSize.X, bbSize.Y, bbSize.Z } })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("WELD_VEHICLE_ERROR", err?.message || "Failed to rig vehicle.");
      }
    }
  );

  // 9. preview_model_4views
  server.tool(
    "preview_model_4views",
    "Render 4 visual angles (front, side, isometric_sw, top) of a target Model or area in one call so AI can inspect 3D geometry from every side and detect missing faces, backward orientation, or overlap.",
    {
      scope: z.string().default("Workspace").describe("Explorer path of the Model or Folder to inspect."),
      width: z.number().int().min(256).max(800).default(512),
      height: z.number().int().min(200).max(600).default(384),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ scope, width, height, sessionId, timeoutMs }) => {
      try {
        const snapRes = await bridge.executeCommand({
          sessionId,
          tool: "capture_map_snapshot",
          args: { rootPath: scope, maxParts: 1500 },
          timeoutMs: timeoutMs || 20000
        });
        if (!snapRes.ok) {
          return errorResponse("PREVIEW_4VIEWS_ERROR", snapRes.error || "Failed to capture snapshot.");
        }
        const snapshot = snapRes.result;
        const baseUrl = config?.publicBaseUrl || snapRes.session?.bridgeUrl || "https://roblox-mcp-tau.vercel.app";
        const presets = ["front", "side", "isometric_sw", "top"];
        const views = [];
        for (const view of presets) {
          const rendered = renderMapSnapshotToPng(snapshot, { view, width, height });
          const stored = await bridge.storeRenderImage(rendered.pngBuffer, {
            meta: { scope, view, tool: "preview_model_4views" }
          });
          views.push({
            view,
            imageUrl: `${baseUrl.replace(/\/+$/, "")}/api/bridge/render?id=${stored.renderId}`,
            renderId: stored.renderId
          });
        }
        return okResponse({
          ok: true,
          tool: "preview_model_4views",
          scope,
          partCount: snapshot?.partCount ?? snapshot?.parts?.length ?? 0,
          bounds: snapshot?.bounds || null,
          views
        });
      } catch (err) {
        return errorResponse("PREVIEW_4VIEWS_ERROR", err?.message || "Failed to render 4 views.");
      }
    }
  );

  // 10. check_design_collisions
  server.tool(
    "check_design_collisions",
    "Audit a scope for visual design bugs: floating objects (gap above ground), z-fighting / duplicate overlapping parts, and unanchored loose parts.",
    {
      scope: z.string().default("Workspace"),
      floatingGapThreshold: z.number().positive().default(1.0),
      maxIssues: z.number().int().min(5).max(150).default(40),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ scope, floatingGapThreshold, maxIssues, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local root, err = __resolvePath(${luauStr(scope)})
if not root then error(err) end
local floating = {}
local zFighting = {}
local unanchored = {}
local seenKey = {}
local parts = {}
for _, d in ipairs(root:GetDescendants()) do
  if d:IsA("BasePart") and not d:IsA("Terrain") then
    table.insert(parts, d)
  end
end
for _, p in ipairs(parts) do
  local key = string.format("%.1f_%.1f_%.1f_%.1f_%.1f_%.1f", p.Position.X, p.Position.Y, p.Position.Z, p.Size.X, p.Size.Y, p.Size.Z)
  if seenKey[key] and #zFighting < ${maxIssues} then
    table.insert(zFighting, { a = seenKey[key], b = p:GetFullName(), pos = { p.Position.X, p.Position.Y, p.Position.Z } })
  else
    seenKey[key] = p:GetFullName()
  end
  if not p.Anchored and #unanchored < ${maxIssues} then
    table.insert(unanchored, p:GetFullName())
  end
  if p.Anchored and p.Size.Y < 40 and p.Position.Y > 0.5 and #floating < ${maxIssues} then
    local rp = RaycastParams.new()
    rp.FilterType = Enum.RaycastFilterType.Exclude
    rp.FilterDescendantsInstances = { p }
    local bottomY = p.Position.Y - p.Size.Y * 0.5
    local hit = workspace:Raycast(Vector3.new(p.Position.X, bottomY + 0.1, p.Position.Z), Vector3.new(0, -100, 0), rp)
    if hit then
      local gap = bottomY - hit.Position.Y
      if gap > ${floatingGapThreshold} and gap < 25 then
        table.insert(floating, { path = p:GetFullName(), gapStuds = math.floor(gap * 100) / 100 })
      end
    end
  end
end
return HttpService:JSONEncode({ ok = true, scope = ${luauStr(scope)}, totalPartsScanned = #parts, floatingCount = #floating, zFightingCount = #zFighting, unanchoredCount = #unanchored, floating = floating, zFighting = zFighting, unanchored = unanchored })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("DESIGN_AUDIT_ERROR", err?.message || "Failed to audit design collisions.");
      }
    }
  );

  // 11. build_ui_layout
  server.tool(
    "build_ui_layout",
    "Create a responsive, modern Roblox ScreenGui HUD component (panel, hud_bar, button_list, speedometer, notification) in StarterGui with UICorner, UIStroke, and scale-based UDim2 layout for both mobile and desktop.",
    {
      guiName: z.string().min(1).max(60).default("GameHUD"),
      preset: z.enum(["panel", "hud_bar", "button_list", "speedometer", "notification"]).default("panel"),
      title: z.string().default("Menu"),
      items: z.array(z.string()).default(["Spawn Car", "Garage", "Settings"]),
      accentHex: z.string().default("#2D7DD2"),
      position: z.enum(["top", "bottom", "left", "right", "center", "bottom_right"]).default("bottom_right"),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async (args) => {
      try {
        const cfgJson = JSON.stringify(args);
        const code = `${RESOLVE_HELPER_LUAU}
local cfg = HttpService:JSONDecode(${luauStr(cfgJson)})
local StarterGui = game:GetService("StarterGui")
local function hexToC3(hex)
  local h = string.gsub(tostring(hex or "#2D7DD2"), "#", "")
  local r = tonumber(string.sub(h, 1, 2), 16) or 45
  local g = tonumber(string.sub(h, 3, 4), 16) or 125
  local b = tonumber(string.sub(h, 5, 6), 16) or 210
  return Color3.fromRGB(r, g, b)
end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: build_ui_layout") end)
local sg = StarterGui:FindFirstChild(cfg.guiName) or Instance.new("ScreenGui")
sg.Name = cfg.guiName
sg.ResetOnSpawn = false
sg.IgnoreGuiInset = false
sg.Parent = StarterGui
local container = Instance.new("Frame")
container.Name = cfg.preset .. "_Frame"
container.BackgroundColor3 = Color3.fromRGB(20, 22, 28)
container.BackgroundTransparency = 0.15
container.BorderSizePixel = 0
local posMap = {
  top = { anchor = Vector2.new(0.5, 0), pos = UDim2.new(0.5, 0, 0.03, 0), size = UDim2.new(0.42, 0, 0.09, 0) },
  bottom = { anchor = Vector2.new(0.5, 1), pos = UDim2.new(0.5, 0, 0.96, 0), size = UDim2.new(0.45, 0, 0.11, 0) },
  left = { anchor = Vector2.new(0, 0.5), pos = UDim2.new(0.02, 0, 0.5, 0), size = UDim2.new(0.18, 0, 0.42, 0) },
  right = { anchor = Vector2.new(1, 0.5), pos = UDim2.new(0.98, 0, 0.5, 0), size = UDim2.new(0.18, 0, 0.42, 0) },
  center = { anchor = Vector2.new(0.5, 0.5), pos = UDim2.new(0.5, 0, 0.5, 0), size = UDim2.new(0.35, 0, 0.48, 0) },
  bottom_right = { anchor = Vector2.new(1, 1), pos = UDim2.new(0.98, 0, 0.96, 0), size = UDim2.new(0.22, 0, 0.16, 0) },
}
local pm = posMap[cfg.position] or posMap.bottom_right
container.AnchorPoint = pm.anchor
container.Position = pm.pos
container.Size = pm.size
container.Parent = sg
local corner = Instance.new("UICorner"); corner.CornerRadius = UDim.new(0, 12); corner.Parent = container
local stroke = Instance.new("UIStroke"); stroke.Color = hexToC3(cfg.accentHex); stroke.Thickness = 2; stroke.Transparency = 0.25; stroke.Parent = container
local pad = Instance.new("UIPadding"); pad.PaddingTop = UDim.new(0, 10); pad.PaddingBottom = UDim.new(0, 10); pad.PaddingLeft = UDim.new(0, 12); pad.PaddingRight = UDim.new(0, 12); pad.Parent = container
local list = Instance.new("UIListLayout"); list.Padding = UDim.new(0, 6); list.FillDirection = (cfg.preset == "hud_bar") and Enum.FillDirection.Horizontal or Enum.FillDirection.Vertical; list.HorizontalAlignment = Enum.HorizontalAlignment.Center; list.VerticalAlignment = Enum.VerticalAlignment.Center; list.Parent = container
local titleLbl = Instance.new("TextLabel")
titleLbl.Name = "Title"
titleLbl.Size = (cfg.preset == "hud_bar") and UDim2.new(0.25, 0, 1, 0) or UDim2.new(1, 0, 0, 24)
titleLbl.BackgroundTransparency = 1
titleLbl.Text = cfg.title
titleLbl.TextColor3 = Color3.fromRGB(245, 247, 250)
titleLbl.Font = Enum.Font.GothamBold
titleLbl.TextScaled = true
titleLbl.Parent = container
if cfg.preset == "speedometer" then
  local spd = Instance.new("TextLabel")
  spd.Name = "SpeedValue"
  spd.Size = UDim2.new(1, 0, 0.6, 0)
  spd.BackgroundTransparency = 1
  spd.Text = "0 KM/H"
  spd.TextColor3 = hexToC3(cfg.accentHex)
  spd.Font = Enum.Font.GothamBlack
  spd.TextScaled = true
  spd.Parent = container
else
  for _, itemName in ipairs(cfg.items or {}) do
    local btn = Instance.new("TextButton")
    btn.Name = string.gsub(itemName, "%s+", "") .. "Btn"
    btn.Size = (cfg.preset == "hud_bar") and UDim2.new(0.22, 0, 0.85, 0) or UDim2.new(1, 0, 0, 32)
    btn.BackgroundColor3 = hexToC3(cfg.accentHex)
    btn.Text = itemName
    btn.TextColor3 = Color3.fromRGB(255, 255, 255)
    btn.Font = Enum.Font.GothamSemibold
    btn.TextScaled = true
    btn.Parent = container
    local bc = Instance.new("UICorner"); bc.CornerRadius = UDim.new(0, 8); bc.Parent = btn
  end
end
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: build_ui_layout done") end)
return HttpService:JSONEncode({ ok = true, guiPath = sg:GetFullName(), framePath = container:GetFullName(), preset = cfg.preset })`;
        const { parsed } = await runLuau(bridge, { code, sessionId: args.sessionId, timeoutMs: args.timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("BUILD_UI_ERROR", err?.message || "Failed to build UI layout.");
      }
    }
  );

  // 12. apply_lighting_preset
  server.tool(
    "apply_lighting_preset",
    "Apply a curated AAA Roblox Lighting + Atmosphere + Post-Processing preset (tropical_day, golden_hour, neon_night, rainy_harbor, foggy_morning) in one click.",
    {
      preset: z.enum(["tropical_day", "golden_hour", "neon_night", "rainy_harbor", "foggy_morning"]).default("tropical_day"),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ preset, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local Lighting = game:GetService("Lighting")
local presets = {
  tropical_day = { clock = 13.5, bright = 2.6, amb = {115, 130, 145}, outAmb = {130, 150, 170}, exp = 0.1, atmDensity = 0.28, atmColor = {195, 225, 255}, bloom = 0.35, sat = 0.12, sunRays = 0.08 },
  golden_hour = { clock = 17.4, bright = 2.2, amb = {140, 105, 85}, outAmb = {185, 135, 95}, exp = 0.15, atmDensity = 0.36, atmColor = {255, 185, 120}, bloom = 0.55, sat = 0.18, sunRays = 0.18 },
  neon_night = { clock = 22.0, bright = 1.1, amb = {35, 42, 68}, outAmb = {45, 55, 90}, exp = 0.2, atmDensity = 0.38, atmColor = {30, 45, 85}, bloom = 0.85, sat = 0.2, sunRays = 0.0 },
  rainy_harbor = { clock = 15.0, bright = 1.5, amb = {85, 95, 110}, outAmb = {95, 105, 120}, exp = -0.05, atmDensity = 0.52, atmColor = {145, 160, 175}, bloom = 0.25, sat = -0.15, sunRays = 0.02 },
  foggy_morning = { clock = 7.2, bright = 1.9, amb = {120, 130, 140}, outAmb = {145, 155, 165}, exp = 0.05, atmDensity = 0.58, atmColor = {210, 220, 230}, bloom = 0.4, sat = -0.05, sunRays = 0.12 },
}
local p = presets[${luauStr(preset)}]
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: apply_lighting_preset") end)
Lighting.ClockTime = p.clock
Lighting.Brightness = p.bright
Lighting.Ambient = Color3.fromRGB(p.amb[1], p.amb[2], p.amb[3])
Lighting.OutdoorAmbient = Color3.fromRGB(p.outAmb[1], p.outAmb[2], p.outAmb[3])
Lighting.ExposureCompensation = p.exp
local atm = Lighting:FindFirstChildOfClass("Atmosphere") or Instance.new("Atmosphere")
atm.Density = p.atmDensity
atm.Color = Color3.fromRGB(p.atmColor[1], p.atmColor[2], p.atmColor[3])
atm.Parent = Lighting
local bloom = Lighting:FindFirstChildOfClass("BloomEffect") or Instance.new("BloomEffect")
bloom.Intensity = p.bloom; bloom.Size = 24; bloom.Threshold = 1.2; bloom.Parent = Lighting
local cc = Lighting:FindFirstChildOfClass("ColorCorrectionEffect") or Instance.new("ColorCorrectionEffect")
cc.Saturation = p.sat; cc.Contrast = 0.06; cc.Parent = Lighting
local sr = Lighting:FindFirstChildOfClass("SunRaysEffect") or Instance.new("SunRaysEffect")
sr.Intensity = p.sunRays; sr.Spread = 0.6; sr.Parent = Lighting
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: apply_lighting_preset done") end)
return HttpService:JSONEncode({ ok = true, preset = ${luauStr(preset)}, clockTime = Lighting.ClockTime, brightness = Lighting.Brightness })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("LIGHTING_PRESET_ERROR", err?.message || "Failed to apply lighting preset.");
      }
    }
  );

  // 13. setup_audio_zones
  server.tool(
    "setup_audio_zones",
    "Create or update global SoundService audio or spatial 3D ambient audio zones (harbor waves, city ambience, lobby music, engine SFX) with clean RollOff distance settings.",
    {
      name: z.string().min(1).max(60),
      soundId: z.string().min(1).describe("Roblox Sound Asset ID (e.g. '123456789' or 'rbxassetid://123456789')."),
      spatial: z.boolean().default(true).describe("If true, creates an invisible anchored SoundPart at position; if false, places Sound in SoundService."),
      position: vec3Schema.optional(),
      volume: z.number().min(0).max(10).default(0.5),
      looped: z.boolean().default(true),
      playing: z.boolean().default(true),
      rollOffMinDistance: z.number().positive().default(20),
      rollOffMaxDistance: z.number().positive().default(180),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async (args) => {
      try {
        const normalizedId = args.soundId.startsWith("rbxassetid://") ? args.soundId : `rbxassetid://${args.soundId.replace(/[^0-9]/g, "")}`;
        const code = `${RESOLVE_HELPER_LUAU}
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: setup_audio_zones") end)
local parent
if ${args.spatial ? "true" : "false"} then
  local folder = workspace:FindFirstChild("AudioZones") or Instance.new("Folder")
  folder.Name = "AudioZones"
  folder.Parent = workspace
  local part = folder:FindFirstChild(${luauStr(args.name + "_Zone")}) or Instance.new("Part")
  part.Name = ${luauStr(args.name + "_Zone")}
  part.Size = Vector3.new(4, 4, 4)
  part.Position = Vector3.new(${args.position?.x ?? 0}, ${args.position?.y ?? 5}, ${args.position?.z ?? 0})
  part.Anchored = true
  part.CanCollide = false
  part.Transparency = 1
  part.Parent = folder
  parent = part
else
  parent = game:GetService("SoundService")
end
local snd = parent:FindFirstChild(${luauStr(args.name)}) or Instance.new("Sound")
snd.Name = ${luauStr(args.name)}
snd.SoundId = ${luauStr(normalizedId)}
snd.Volume = ${args.volume}
snd.Looped = ${args.looped ? "true" : "false"}
snd.RollOffMinDistance = ${args.rollOffMinDistance}
snd.RollOffMaxDistance = ${args.rollOffMaxDistance}
snd.Playing = ${args.playing ? "true" : "false"}
snd.Parent = parent
pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: setup_audio_zones done") end)
return HttpService:JSONEncode({ ok = true, soundPath = snd:GetFullName(), soundId = snd.SoundId, spatial = ${args.spatial ? "true" : "false"} })`;
        const { parsed } = await runLuau(bridge, { code, sessionId: args.sessionId, timeoutMs: args.timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("AUDIO_ZONE_ERROR", err?.message || "Failed to setup audio zone.");
      }
    }
  );

  // 14. audit_performance
  server.tool(
    "audit_performance",
    "Audit the Roblox project for mobile/PC lag causes (part/MeshPart counts, heavy models, tiny parts with CastShadow=true, scripts with tight while-true loops) and optionally autoOptimize tiny decorative shadows.",
    {
      scope: z.string().default("Workspace"),
      autoOptimize: z.boolean().default(false).describe("If true, disables CastShadow on tiny decorative parts (< 2 studs) inside one Undo checkpoint."),
      sessionId: sessionIdSchema,
      timeoutMs: timeoutMsSchema
    },
    async ({ scope, autoOptimize, sessionId, timeoutMs }) => {
      try {
        const code = `${RESOLVE_HELPER_LUAU}
local root, err = __resolvePath(${luauStr(scope)})
if not root then error(err) end
local totalParts, meshParts, tinyShadowParts, optimized = 0, 0, 0, 0
local modelCounts = {}
if ${autoOptimize ? "true" : "false"} then
  pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: audit_performance autoOptimize") end)
end
for _, d in ipairs(root:GetDescendants()) do
  if d:IsA("BasePart") and not d:IsA("Terrain") then
    totalParts += 1
    if d:IsA("MeshPart") then meshParts += 1 end
    local maxDim = math.max(d.Size.X, d.Size.Y, d.Size.Z)
    if maxDim < 2 and d.CastShadow then
      tinyShadowParts += 1
      if ${autoOptimize ? "true" : "false"} then
        d.CastShadow = false
        optimized += 1
      end
    end
  elseif d:IsA("Model") and d.Parent == root then
    local c = 0
    for _, sub in ipairs(d:GetDescendants()) do if sub:IsA("BasePart") then c += 1 end end
    table.insert(modelCounts, { name = d.Name, partCount = c })
  end
end
table.sort(modelCounts, function(a, b) return a.partCount > b.partCount end)
local topHeavy = {}
for i = 1, math.min(10, #modelCounts) do table.insert(topHeavy, modelCounts[i]) end
local riskyLoops = {}
for _, sName in ipairs({ "ServerScriptService", "ReplicatedStorage", "StarterPlayer", "Workspace" }) do
  local svc = game:GetService(sName)
  for _, d in ipairs(svc:GetDescendants()) do
    if d:IsA("LuaSourceContainer") then
      local okS, src = pcall(function() return d.Source end)
      if okS and type(src) == "string" and string.find(src, "while%s+true%s+do") and not string.find(src, "wait") then
        table.insert(riskyLoops, d:GetFullName())
      end
    end
  end
end
if ${autoOptimize ? "true" : "false"} then
  pcall(function() ChangeHistoryService:SetWaypoint("Roblox MCP: audit_performance done") end)
end
return HttpService:JSONEncode({ ok = true, scope = ${luauStr(scope)}, totalParts = totalParts, meshParts = meshParts, tinyShadowParts = tinyShadowParts, optimizedTinyShadows = optimized, topHeavyModels = topHeavy, riskyTightLoops = riskyLoops })`;
        const { parsed } = await runLuau(bridge, { code, sessionId, timeoutMs });
        return okResponse(parsed);
      } catch (err) {
        return errorResponse("PERF_AUDIT_ERROR", err?.message || "Failed to audit performance.");
      }
    }
  );

  return server;
}
