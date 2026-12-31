--!strict
--[[
    Roblox Studio MCP Connector Plugin (v1.1.0)
    Repository: https://github.com/levinn68/roblox-mcp

    Uses Roblox Studio's supported HttpService:RequestAsync HTTPS polling bridge.
    No long-lived secrets are stored in this file. Pair using a short-lived one-time
    pairing token generated from your deployed bridge (POST /api/bridge/pairing-token).
]]

local HttpService = game:GetService("HttpService")
local Selection = game:GetService("Selection")
local LogService = game:GetService("LogService")
local ScriptContext = game:GetService("ScriptContext")
local RunService = game:GetService("RunService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local TestService = game:GetService("TestService")

local PLUGIN_VERSION = "1.1.0"
local SETTING_BRIDGE_URL = "RobloxMCP_BridgeUrl"
local MAX_OUTPUT_LOGS = 500
local MAX_SCRIPT_ERRORS = 200

local STANDARD_SERVICES = {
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
    "Teams",
}

local PROTECTED_SERVICES: { [string]: boolean } = {}
for _, svcName in ipairs(STANDARD_SERVICES) do
    PROTECTED_SERVICES[svcName] = true
end

-- Runtime state (secrets kept strictly in memory, never persisted to disk)
local state = {
    connected = false,
    connecting = false,
    bridgeUrl = tostring(plugin:GetSetting(SETTING_BRIDGE_URL) or ""),
    sessionId = "",
    sessionToken = "",
    allowLuauExecution = false,
    pollIntervalSec = 0.5,
    heartbeatIntervalSec = 15,
    backoffSec = 1,
    pollGeneration = 0,
}

-- Ring buffers for Output logs and Script errors
local outputLogs: { { timestamp: number, level: string, message: string } } = {}
local scriptErrors: { { timestamp: number, message: string, trace: string, scriptPath: string } } = {}

local function pushBounded(list: { any }, item: any, maxLen: number)
    table.insert(list, item)
    if #list > maxLen then
        table.remove(list, 1)
    end
end

local messageOutConn = LogService.MessageOut:Connect(function(message: string, messageType: Enum.MessageType)
    local level = "output"
    if messageType == Enum.MessageType.MessageInfo then
        level = "info"
    elseif messageType == Enum.MessageType.MessageWarning then
        level = "warning"
    elseif messageType == Enum.MessageType.MessageError then
        level = "error"
    end
    pushBounded(outputLogs, {
        timestamp = os.time(),
        level = level,
        message = message,
    }, MAX_OUTPUT_LOGS)
end)

local scriptErrorConn = ScriptContext.Error:Connect(function(message: string, trace: string, scriptInstance: Instance?)
    pushBounded(scriptErrors, {
        timestamp = os.time(),
        message = tostring(message),
        trace = tostring(trace),
        scriptPath = if scriptInstance then scriptInstance:GetFullName() else "unknown",
    }, MAX_SCRIPT_ERRORS)
end)

-- Utility: Normalize Bridge URL
local function normalizeUrl(raw: string): string
    local trimmed = string.gsub(raw, "^%s*(.-)%s*$", "%1")
    trimmed = string.gsub(trimmed, "/+$", "")
    return trimmed
end

local function round2(n: number): number
    return math.floor(n * 100 + 0.5) / 100
end

local function round3(n: number): number
    return math.floor(n * 1000 + 0.5) / 1000
end

local function getPartShape(part: BasePart): string
    if part:IsA("WedgePart") or part:IsA("CornerWedgePart") then
        return "Wedge"
    end
    if part:IsA("Part") then
        local shape = (part :: Part).Shape
        if shape == Enum.PartType.Ball then
            return "Ball"
        elseif shape == Enum.PartType.Cylinder then
            return "Cylinder"
        elseif shape == Enum.PartType.Wedge or shape == Enum.PartType.CornerWedge then
            return "Wedge"
        end
    end
    return "Block"
end

local function getTopGroupName(inst: Instance, root: Instance): string
    local cur: Instance = inst
    while cur.Parent ~= nil and cur.Parent ~= root and cur.Parent ~= game do
        cur = cur.Parent
    end
    return cur.Name
end

-- Utility: Resolve dot-separated Explorer path
local function resolvePath(pathStr: string): (Instance?, string?)
    if pathStr == "" or pathStr == "game" then
        return game, nil
    end

    local parts = string.split(pathStr, ".")
    local startIdx = 1
    if parts[1] == "game" then
        startIdx = 2
    end

    local current: Instance = game
    for i = startIdx, #parts do
        local segment = parts[i]
        if segment ~= "" then
            local nextInst: Instance? = nil
            if current == game then
                local ok, svc = pcall(function()
                    return game:GetService(segment)
                end)
                if ok and svc then
                    nextInst = svc
                else
                    nextInst = game:FindFirstChild(segment)
                end
            else
                nextInst = current:FindFirstChild(segment)
            end
            if not nextInst then
                return nil, string.format("Instance not found at segment '%s' in path '%s'", segment, pathStr)
            end
            current = nextInst
        end
    end

    return current, nil
end

-- Utility: Serialize Roblox values safely for JSON
local function serializeValue(val: any): any
    local t = typeof(val)
    if t == "string" or t == "number" or t == "boolean" or t == "nil" then
        return val
    elseif t == "Vector3" then
        return { type = "Vector3", x = val.X, y = val.Y, z = val.Z }
    elseif t == "Vector2" then
        return { type = "Vector2", x = val.X, y = val.Y }
    elseif t == "Color3" then
        return { type = "Color3", r = val.R, g = val.G, b = val.B }
    elseif t == "BrickColor" then
        return { type = "BrickColor", name = val.Name }
    elseif t == "UDim2" then
        return {
            type = "UDim2",
            xScale = val.X.Scale,
            xOffset = val.X.Offset,
            yScale = val.Y.Scale,
            yOffset = val.Y.Offset,
        }
    elseif t == "CFrame" then
        local pos = val.Position
        return { type = "CFrame", x = pos.X, y = pos.Y, z = pos.Z, components = { val:GetComponents() } }
    elseif t == "EnumItem" then
        return { type = "Enum", enumType = tostring(val.EnumType), name = val.Name }
    elseif t == "NumberRange" then
        return { type = "NumberRange", min = val.Min, max = val.Max }
    elseif t == "Instance" then
        return { type = "Instance", className = val.ClassName, fullName = val:GetFullName() }
    end
    return tostring(val)
end

-- Utility: Deserialize JSON value into Roblox datatype
local function deserializeValue(val: any): any
    if type(val) ~= "table" then
        return val
    end
    local vtype = val.type
    if vtype == "Vector3" then
        return Vector3.new(tonumber(val.x) or 0, tonumber(val.y) or 0, tonumber(val.z) or 0)
    elseif vtype == "Vector2" then
        return Vector2.new(tonumber(val.x) or 0, tonumber(val.y) or 0)
    elseif vtype == "Color3" then
        if val.fromRGB then
            return Color3.fromRGB(tonumber(val.r) or 0, tonumber(val.g) or 0, tonumber(val.b) or 0)
        end
        return Color3.new(tonumber(val.r) or 0, tonumber(val.g) or 0, tonumber(val.b) or 0)
    elseif vtype == "BrickColor" then
        return BrickColor.new(tostring(val.name or "Medium stone grey"))
    elseif vtype == "UDim2" then
        return UDim2.new(
            tonumber(val.xScale) or 0,
            tonumber(val.xOffset) or 0,
            tonumber(val.yScale) or 0,
            tonumber(val.yOffset) or 0
        )
    elseif vtype == "CFrame" then
        if type(val.components) == "table" and #val.components == 12 then
            return CFrame.new(table.unpack(val.components))
        end
        return CFrame.new(tonumber(val.x) or 0, tonumber(val.y) or 0, tonumber(val.z) or 0)
    elseif vtype == "NumberRange" then
        return NumberRange.new(tonumber(val.min) or 0, tonumber(val.max) or 0)
    elseif vtype == "Enum" then
        local enumGroup = (Enum :: any)[tostring(val.enumType)]
        if enumGroup and enumGroup[tostring(val.name)] then
            return enumGroup[tostring(val.name)]
        end
        error(string.format("Invalid Enum: %s.%s", tostring(val.enumType), tostring(val.name)))
    end
    return val
end

local COMMON_INSPECT_PROPS = {
    "Name",
    "ClassName",
    "Archivable",
    "Position",
    "Size",
    "CFrame",
    "Anchored",
    "CanCollide",
    "Transparency",
    "Color",
    "Material",
    "Text",
    "Value",
    "Enabled",
    "Disabled",
    "Visible",
    "RunContext",
}

local function summarizeInstance(inst: Instance, includeProps: boolean): { [string]: any }
    local summary: { [string]: any } = {
        name = inst.Name,
        className = inst.ClassName,
        fullName = inst:GetFullName(),
        childCount = #inst:GetChildren(),
    }
    if includeProps then
        local props: { [string]: any } = {}
        for _, propName in ipairs(COMMON_INSPECT_PROPS) do
            local ok, value = pcall(function()
                return (inst :: any)[propName]
            end)
            if ok then
                props[propName] = serializeValue(value)
            end
        end
        summary.properties = props
        local attrs = inst:GetAttributes()
        local serializedAttrs: { [string]: any } = {}
        for k, v in pairs(attrs) do
            serializedAttrs[k] = serializeValue(v)
        end
        summary.attributes = serializedAttrs
    end
    return summary
end

-- Command Handlers (all 15 Studio-side MCP tools)
local handlers: { [string]: (args: { [string]: any }) -> any } = {}

handlers.inspect_instance = function(args)
    local inst, err = resolvePath(tostring(args.path or ""))
    if not inst then
        error(err or "Instance not found")
    end
    local info = summarizeInstance(inst, true)
    if args.includeChildren ~= false then
        local maxChildren = math.min(tonumber(args.maxChildren) or 50, 200)
        local children = inst:GetChildren()
        local childList = {}
        for i = 1, math.min(#children, maxChildren) do
            local c = children[i]
            table.insert(childList, {
                name = c.Name,
                className = c.ClassName,
                fullName = c:GetFullName(),
                childCount = #c:GetChildren(),
            })
        end
        info.children = childList
        info.childrenTruncated = #children > maxChildren
    end
    return info
end

handlers.search_game_tree = function(args)
    local query = string.lower(tostring(args.query or ""))
    local scope = tostring(args.scope or "Workspace")
    local classFilter = if args.className then tostring(args.className) else nil
    local maxResults = math.min(tonumber(args.maxResults) or 50, 200)

    local root, err = resolvePath(scope)
    if not root then
        error(err or ("Scope not found: " .. scope))
    end

    local matches = {}
    local descendants = root:GetDescendants()
    for _, desc in ipairs(descendants) do
        if #matches >= maxResults then
            break
        end
        local nameMatch = string.find(string.lower(desc.Name), query, 1, true) ~= nil
        local classMatch = string.find(string.lower(desc.ClassName), query, 1, true) ~= nil
        local exactClassOk = (classFilter == nil) or (desc.ClassName == classFilter)
        if exactClassOk and (nameMatch or classMatch) then
            table.insert(matches, {
                name = desc.Name,
                className = desc.ClassName,
                fullName = desc:GetFullName(),
            })
        end
    end

    return {
        scope = scope,
        query = args.query,
        className = classFilter,
        count = #matches,
        matches = matches,
    }
end

handlers.script_read = function(args)
    local inst, err = resolvePath(tostring(args.path or ""))
    if not inst then
        error(err or "Script not found")
    end
    if not inst:IsA("LuaSourceContainer") then
        error(string.format("Instance '%s' is a %s, not a Script/LocalScript/ModuleScript", inst:GetFullName(), inst.ClassName))
    end

    local source = (inst :: any).Source :: string
    local lines = string.split(source, "\n")
    local totalLines = #lines
    local startLine = math.max(1, tonumber(args.startLine) or 1)
    local endLine = math.min(totalLines, tonumber(args.endLine) or totalLines)

    local slice = {}
    for i = startLine, endLine do
        table.insert(slice, lines[i])
    end

    return {
        path = inst:GetFullName(),
        className = inst.ClassName,
        totalLines = totalLines,
        startLine = startLine,
        endLine = endLine,
        source = table.concat(slice, "\n"),
    }
end

handlers.script_edit = function(args)
    local inst, err = resolvePath(tostring(args.path or ""))
    if not inst then
        error(err or "Script not found")
    end
    if not inst:IsA("LuaSourceContainer") then
        error(string.format("Instance '%s' is a %s, not a Script/LocalScript/ModuleScript", inst:GetFullName(), inst.ClassName))
    end

    local mode = tostring(args.mode or "replace")
    local oldSource = (inst :: any).Source :: string
    local newSource = oldSource

    if mode == "replace" then
        newSource = tostring(args.source or "")
    elseif mode == "patch" then
        local target = tostring(args.targetText or "")
        local replacement = tostring(args.replacementText or "")
        local startIdx, endIdx = string.find(oldSource, target, 1, true)
        if not startIdx or not endIdx then
            error("targetText was not found verbatim in script source.")
        end
        newSource = string.sub(oldSource, 1, startIdx - 1) .. replacement .. string.sub(oldSource, endIdx + 1)
    else
        error("Unsupported script_edit mode: " .. mode)
    end

    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: Before script_edit")
    end)
    ;(inst :: any).Source = newSource
    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: After script_edit")
    end)

    return {
        path = inst:GetFullName(),
        className = inst.ClassName,
        mode = mode,
        previousLength = #oldSource,
        newLength = #newSource,
    }
end

handlers.execute_luau = function(args)
    if not state.allowLuauExecution then
        error("Remote Luau execution is disabled in the Roblox Studio plugin UI. Enable 'Allow Remote Luau' in the Roblox MCP panel first.")
    end
    local code = tostring(args.code or "")
    local fn, compileErr = loadstring(code)
    if not fn then
        error("Luau compile error: " .. tostring(compileErr))
    end
    local results = table.pack(pcall(fn))
    local ok = results[1]
    if not ok then
        error("Luau runtime error: " .. tostring(results[2]))
    end
    local serializedReturns = {}
    for i = 2, results.n do
        table.insert(serializedReturns, serializeValue(results[i]))
    end
    return {
        executed = true,
        returnValues = serializedReturns,
    }
end

handlers.start_stop_play = function(args)
    local action = tostring(args.action or "status")
    local currentStatus = {
        isRunning = RunService:IsRunning(),
        isRunMode = RunService:IsRunMode(),
        isEdit = RunService:IsEdit(),
    }

    if action == "status" then
        return currentStatus
    elseif action == "start" or action == "run" then
        if currentStatus.isRunning then
            return { action = action, alreadyRunning = true, state = currentStatus }
        end
        local ok, execErr = pcall(function()
            if action == "run" then
                RunService:Run()
            else
                TestService:Run()
            end
        end)
        if not ok then
            error(
                string.format(
                    "Studio rejected programmatic playtest '%s' (%s). Start playtest manually or grant plugin test permissions.",
                    action,
                    tostring(execErr)
                )
            )
        end
        return { action = action, triggered = true, isRunning = RunService:IsRunning() }
    elseif action == "stop" then
        local ok, execErr = pcall(function()
            RunService:Stop()
        end)
        if not ok then
            error("Studio rejected programmatic stop (" .. tostring(execErr) .. ").")
        end
        return { action = "stop", triggered = true, isRunning = RunService:IsRunning() }
    end

    error("Unknown start_stop_play action: " .. action)
end

handlers.get_selected_instance = function(args)
    local includeProps = args.includeProperties == true
    local selected = Selection:Get()
    local items = {}
    for _, inst in ipairs(selected) do
        table.insert(items, summarizeInstance(inst, includeProps))
    end
    return {
        count = #items,
        selection = items,
    }
end

handlers.get_game_services = function()
    local services = {}
    for _, svcName in ipairs(STANDARD_SERVICES) do
        local ok, svc = pcall(function()
            return game:GetService(svcName)
        end)
        if ok and svc then
            table.insert(services, {
                name = svc.Name,
                className = svc.ClassName,
                childCount = #svc:GetChildren(),
            })
        end
    end
    return {
        placeId = game.PlaceId,
        placeName = game.Name,
        services = services,
    }
end

handlers.create_instance = function(args)
    local className = tostring(args.className or "")
    local parentPath = tostring(args.parentPath or "Workspace")
    local parent, err = resolvePath(parentPath)
    if not parent then
        error(err or ("Parent not found: " .. parentPath))
    end

    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: Before create_instance")
    end)

    local inst = Instance.new(className)
    if args.name and tostring(args.name) ~= "" then
        inst.Name = tostring(args.name)
    end
    if type(args.properties) == "table" then
        for propName, rawVal in pairs(args.properties) do
            (inst :: any)[propName] = deserializeValue(rawVal)
        end
    end
    inst.Parent = parent

    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: After create_instance")
    end)

    return summarizeInstance(inst, true)
end

handlers.delete_instance = function(args)
    local pathStr = tostring(args.path or "")
    local inst, err = resolvePath(pathStr)
    if not inst then
        error(err or ("Instance not found: " .. pathStr))
    end
    if inst == game or (inst.Parent == game and PROTECTED_SERVICES[inst.ClassName]) then
        error(string.format("Refusing to delete core DataModel service '%s'.", inst:GetFullName()))
    end

    local fullName = inst:GetFullName()
    local className = inst.ClassName
    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: Before delete_instance")
    end)
    inst:Destroy()
    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: After delete_instance")
    end)

    return {
        deleted = true,
        fullName = fullName,
        className = className,
    }
end

handlers.set_instance_property = function(args)
    local pathStr = tostring(args.path or "")
    local propName = tostring(args.property or "")
    local inst, err = resolvePath(pathStr)
    if not inst then
        error(err or ("Instance not found: " .. pathStr))
    end

    local converted = deserializeValue(args.value)
    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: Before set_instance_property")
    end)
    ;(inst :: any)[propName] = converted
    pcall(function()
        ChangeHistoryService:SetWaypoint("Roblox MCP: After set_instance_property")
    end)

    local readOk, currentVal = pcall(function()
        return (inst :: any)[propName]
    end)
    return {
        path = inst:GetFullName(),
        property = propName,
        value = if readOk then serializeValue(currentVal) else serializeValue(converted),
    }
end

handlers.get_script_errors = function(args)
    local limit = math.min(tonumber(args.limit) or 50, MAX_SCRIPT_ERRORS)
    local results = {}
    local startIdx = math.max(1, #scriptErrors - limit + 1)
    for i = startIdx, #scriptErrors do
        table.insert(results, scriptErrors[i])
    end
    if args.clear == true then
        table.clear(scriptErrors)
    end
    return {
        count = #results,
        errors = results,
    }
end

handlers.get_output_logs = function(args)
    local levelFilter = tostring(args.level or "all")
    local limit = math.min(tonumber(args.limit) or 100, MAX_OUTPUT_LOGS)
    local filtered = {}
    for _, entry in ipairs(outputLogs) do
        if levelFilter == "all" or entry.level == levelFilter then
            table.insert(filtered, entry)
        end
    end
    local results = {}
    local startIdx = math.max(1, #filtered - limit + 1)
    for i = startIdx, #filtered do
        table.insert(results, filtered[i])
    end
    if args.clear == true then
        table.clear(outputLogs)
    end
    return {
        level = levelFilter,
        count = #results,
        logs = results,
    }
end

handlers.capture_map_snapshot = function(args)
    local rootPath = tostring(args.rootPath or "Workspace")
    local maxParts = math.min(math.max(tonumber(args.maxParts) or 1200, 10), 2500)
    local includeTransparent = args.includeTransparent == true

    local root, err = resolvePath(rootPath)
    if not root then
        error(err or ("Root path not found: " .. rootPath))
    end

    local candidates: { { part: BasePart, vol: number } } = {}
    local function collectPart(inst: Instance)
        if inst:IsA("BasePart") and not inst:IsA("Terrain") then
            local bp = inst :: BasePart
            if includeTransparent or bp.Transparency < 0.98 then
                local s = bp.Size
                local vol = math.abs(s.X * s.Y * s.Z)
                table.insert(candidates, { part = bp, vol = vol })
            end
        end
    end

    collectPart(root)
    for _, desc in ipairs(root:GetDescendants()) do
        collectPart(desc)
    end

    local totalBaseParts = #candidates
    if totalBaseParts > maxParts then
        table.sort(candidates, function(a, b)
            return a.vol > b.vol
        end)
    end

    local partsOut = {}
    local limit = math.min(totalBaseParts, maxParts)
    for i = 1, limit do
        local bp = candidates[i].part
        local x, y, z, r00, r01, r02, r10, r11, r12, r20, r21, r22 = bp.CFrame:GetComponents()
        local sz = bp.Size
        local col = bp.Color
        table.insert(partsOut, {
            n = bp.Name,
            p = bp:GetFullName(),
            c = bp.ClassName,
            sh = getPartShape(bp),
            pos = { round2(x), round2(y), round2(z) },
            sz = { round2(sz.X), round2(sz.Y), round2(sz.Z) },
            rot = {
                round3(r00), round3(r01), round3(r02),
                round3(r10), round3(r11), round3(r12),
                round3(r20), round3(r21), round3(r22),
            },
            col = {
                math.floor(col.R * 255 + 0.5),
                math.floor(col.G * 255 + 0.5),
                math.floor(col.B * 255 + 0.5),
            },
            tr = round2(bp.Transparency),
            anc = bp.Anchored,
            colOn = bp.CanCollide,
            mat = bp.Material.Name,
            m = getTopGroupName(bp, root),
        })
    end

    local camInfo: any = nil
    local cam = workspace.CurrentCamera
    if cam then
        local cpos = cam.CFrame.Position
        local clook = cam.CFrame.LookVector
        camInfo = {
            pos = { round2(cpos.X), round2(cpos.Y), round2(cpos.Z) },
            lookVector = { round3(clook.X), round3(clook.Y), round3(clook.Z) },
            fov = round2(cam.FieldOfView),
        }
    end

    return {
        rootPath = root:GetFullName(),
        totalBaseParts = totalBaseParts,
        capturedParts = #partsOut,
        truncated = totalBaseParts > maxParts,
        camera = camInfo,
        parts = partsOut,
    }
end

handlers.set_camera = function(args)
    local cam = workspace.CurrentCamera
    if not cam then
        error("Workspace.CurrentCamera is not available.")
    end

    local eyeVec: Vector3? = nil
    local targetVec: Vector3? = nil

    if args.focusPath and tostring(args.focusPath) ~= "" then
        local inst, err = resolvePath(tostring(args.focusPath))
        if not inst then
            error(err or ("focusPath not found: " .. tostring(args.focusPath)))
        end
        local center = Vector3.new(0, 0, 0)
        local size = Vector3.new(20, 20, 20)
        if inst:IsA("BasePart") then
            center = (inst :: BasePart).Position
            size = (inst :: BasePart).Size
        elseif inst:IsA("Model") then
            local cf, sz = (inst :: Model):GetBoundingBox()
            center = cf.Position
            size = sz
        else
            local minV = Vector3.new(math.huge, math.huge, math.huge)
            local maxV = Vector3.new(-math.huge, -math.huge, -math.huge)
            local found = false
            for _, d in ipairs(inst:GetDescendants()) do
                if d:IsA("BasePart") and not d:IsA("Terrain") then
                    local bp = d :: BasePart
                    local half = bp.Size * 0.5
                    local p = bp.Position
                    minV = Vector3.new(math.min(minV.X, p.X - half.X), math.min(minV.Y, p.Y - half.Y), math.min(minV.Z, p.Z - half.Z))
                    maxV = Vector3.new(math.max(maxV.X, p.X + half.X), math.max(maxV.Y, p.Y + half.Y), math.max(maxV.Z, p.Z + half.Z))
                    found = true
                end
            end
            if found then
                center = (minV + maxV) * 0.5
                size = maxV - minV
            end
        end
        local radius = math.max(8, size.Magnitude * 0.5)
        local dist = tonumber(args.distance) or (radius * 2.1)
        targetVec = center
        eyeVec = center + Vector3.new(dist * 0.72, dist * 0.58, dist * 0.72)
    else
        if type(args.position) ~= "table" or type(args.lookAt) ~= "table" then
            error("Provide either focusPath or both position and lookAt.")
        end
        eyeVec = Vector3.new(tonumber(args.position.x) or 0, tonumber(args.position.y) or 10, tonumber(args.position.z) or 0)
        targetVec = Vector3.new(tonumber(args.lookAt.x) or 0, tonumber(args.lookAt.y) or 0, tonumber(args.lookAt.z) or 0)
    end

    if eyeVec and targetVec then
        cam.CFrame = CFrame.lookAt(eyeVec, targetVec)
    end
    if args.fov ~= nil then
        cam.FieldOfView = math.clamp(tonumber(args.fov) or 70, 20, 110)
    end

    local finalPos = cam.CFrame.Position
    local finalLook = cam.CFrame.LookVector
    return {
        updated = true,
        position = { round2(finalPos.X), round2(finalPos.Y), round2(finalPos.Z) },
        lookVector = { round3(finalLook.X), round3(finalLook.Y), round3(finalLook.Z) },
        fov = round2(cam.FieldOfView),
    }
end

-- HTTP Bridge Client Helpers
local function httpJson(method: string, path: string, body: any?, bearerToken: string?, extraHeaders: { [string]: string }?)
    local headers: { [string]: string } = {
        ["Content-Type"] = "application/json",
    }
    if bearerToken and bearerToken ~= "" then
        headers["Authorization"] = "Bearer " .. bearerToken
    end
    if extraHeaders then
        for k, v in pairs(extraHeaders) do
            headers[k] = v
        end
    end

    local requestOpts: any = {
        Url = state.bridgeUrl .. path,
        Method = method,
        Headers = headers,
    }
    if body ~= nil then
        requestOpts.Body = HttpService:JSONEncode(body)
    end

    local ok, response = pcall(function()
        return HttpService:RequestAsync(requestOpts)
    end)
    if not ok then
        return false, 0, { error = { message = tostring(response) } }
    end

    local decoded: any = nil
    if response.Body and response.Body ~= "" then
        local decOk, parsed = pcall(function()
            return HttpService:JSONDecode(response.Body)
        end)
        if decOk then
            decoded = parsed
        end
    end

    return response.Success, response.StatusCode, decoded or {}
end

local updateUiStatus: (text: string, color: Color3?) -> ()

local function disconnectBridge(notifyServer: boolean)
    state.pollGeneration += 1
    local oldSessionId = state.sessionId
    local oldToken = state.sessionToken
    state.connected = false
    state.connecting = false
    state.sessionId = ""
    state.sessionToken = ""

    if notifyServer and oldSessionId ~= "" and oldToken ~= "" and state.bridgeUrl ~= "" then
        task.spawn(function()
            httpJson("POST", "/api/bridge/disconnect", { sessionId = oldSessionId }, oldToken, {
                ["X-Roblox-Session-Id"] = oldSessionId,
            })
        end)
    end

    if updateUiStatus then
        updateUiStatus("Disconnected", Color3.fromRGB(200, 120, 120))
    end
end

local function executeAndSubmitCommand(cmd: { [string]: any })
    local commandId = tostring(cmd.commandId or "")
    local tool = tostring(cmd.tool or "")
    local args = if type(cmd.args) == "table" then cmd.args else {}
    local startedAt = os.clock()

    local handler = handlers[tool]
    local ok = false
    local result: any = nil
    local errMsg: string? = nil

    if not handler then
        errMsg = "Unsupported Studio command: " .. tool
    else
        local callOk, callRes = pcall(handler, args)
        if callOk then
            ok = true
            result = callRes
        else
            errMsg = tostring(callRes)
        end
    end

    local durationMs = math.floor((os.clock() - startedAt) * 1000)
    httpJson("POST", "/api/bridge/result", {
        sessionId = state.sessionId,
        commandId = commandId,
        ok = ok,
        result = result,
        error = errMsg,
        durationMs = durationMs,
    }, state.sessionToken, {
        ["X-Roblox-Session-Id"] = state.sessionId,
    })
end

local function startLoops(generation: number)
    task.spawn(function()
        while state.connected and state.pollGeneration == generation do
            local ok, statusCode, data = httpJson(
                "GET",
                "/api/bridge/poll?waitMs=3000&maxCommands=10&sessionId=" .. HttpService:UrlEncode(state.sessionId),
                nil,
                state.sessionToken,
                { ["X-Roblox-Session-Id"] = state.sessionId }
            )

            if not state.connected or state.pollGeneration ~= generation then
                break
            end

            if ok and data and data.ok then
                state.backoffSec = 1
                local commands = data.commands
                if type(commands) == "table" then
                    for _, cmd in ipairs(commands) do
                        executeAndSubmitCommand(cmd)
                    end
                end
                task.wait(state.pollIntervalSec)
            elseif statusCode == 401 or statusCode == 403 then
                warn("[Roblox MCP] Session expired or revoked (HTTP " .. tostring(statusCode) .. "). Please re-pair.")
                disconnectBridge(false)
                updateUiStatus("Session expired — re-pair required", Color3.fromRGB(235, 160, 70))
                break
            else
                updateUiStatus(
                    string.format("Reconnecting in %ds (HTTP %d)...", state.backoffSec, statusCode),
                    Color3.fromRGB(235, 190, 70)
                )
                task.wait(state.backoffSec)
                state.backoffSec = math.min(state.backoffSec * 2, 30)
            end
        end
    end)

    task.spawn(function()
        while state.connected and state.pollGeneration == generation do
            task.wait(state.heartbeatIntervalSec)
            if not state.connected or state.pollGeneration ~= generation then
                break
            end
            httpJson("POST", "/api/bridge/heartbeat", {
                sessionId = state.sessionId,
                placeId = game.PlaceId,
                placeName = game.Name,
                isPlaying = RunService:IsRunning(),
            }, state.sessionToken, {
                ["X-Roblox-Session-Id"] = state.sessionId,
            })
        end
    end)
end

-- Build DockWidget UI
local toolbar = plugin:CreateToolbar("Roblox MCP")
local toggleButton = toolbar:CreateButton(
    "Roblox MCP",
    "Open the Roblox MCP remote bridge connector panel",
    ""
)

local widgetInfo = DockWidgetPluginGuiInfo.new(
    Enum.InitialDockState.Float,
    false,
    false,
    340,
    290,
    280,
    240
)
local widget = plugin:CreateDockWidgetPluginGui("RobloxMCPConnectorWidget", widgetInfo)
widget.Title = "Roblox MCP Connector"

local rootFrame = Instance.new("Frame")
rootFrame.Size = UDim2.fromScale(1, 1)
rootFrame.BackgroundColor3 = Color3.fromRGB(34, 34, 38)
rootFrame.BorderSizePixel = 0
rootFrame.Parent = widget

local layout = Instance.new("UIListLayout")
layout.Padding = UDim.new(0, 8)
layout.Parent = rootFrame

local padding = Instance.new("UIPadding")
padding.PaddingTop = UDim.new(0, 12)
padding.PaddingBottom = UDim.new(0, 12)
padding.PaddingLeft = UDim.new(0, 12)
padding.PaddingRight = UDim.new(0, 12)
padding.Parent = rootFrame

local function makeLabel(text: string): TextLabel
    local lbl = Instance.new("TextLabel")
    lbl.Size = UDim2.new(1, 0, 0, 18)
    lbl.BackgroundTransparency = 1
    lbl.Text = text
    lbl.TextColor3 = Color3.fromRGB(220, 220, 225)
    lbl.TextXAlignment = Enum.TextXAlignment.Left
    lbl.Font = Enum.Font.SourceSansSemibold
    lbl.TextSize = 14
    lbl.Parent = rootFrame
    return lbl
end

local function makeInput(placeholder: string, initialText: string): TextBox
    local box = Instance.new("TextBox")
    box.Size = UDim2.new(1, 0, 0, 30)
    box.BackgroundColor3 = Color3.fromRGB(48, 48, 54)
    box.TextColor3 = Color3.fromRGB(245, 245, 248)
    box.PlaceholderColor3 = Color3.fromRGB(145, 145, 155)
    box.PlaceholderText = placeholder
    box.Text = initialText
    box.ClearTextOnFocus = false
    box.TextXAlignment = Enum.TextXAlignment.Left
    box.Font = Enum.Font.Code
    box.TextSize = 13
    box.Parent = rootFrame
    return box
end

local statusLabel = makeLabel("Status: Disconnected")
statusLabel.TextColor3 = Color3.fromRGB(200, 120, 120)

makeLabel("Bridge HTTPS URL")
local urlBox = makeInput("https://your-roblox-mcp.vercel.app", state.bridgeUrl)

makeLabel("One-Time Pairing Token (never saved to disk)")
local tokenBox = makeInput("rblx_pair_...", "")

local luauToggle = Instance.new("TextButton")
luauToggle.Size = UDim2.new(1, 0, 0, 28)
luauToggle.BackgroundColor3 = Color3.fromRGB(60, 60, 68)
luauToggle.TextColor3 = Color3.fromRGB(235, 235, 240)
luauToggle.Font = Enum.Font.SourceSansSemibold
luauToggle.TextSize = 13
luauToggle.Text = "Allow Remote Luau Execution: OFF"
luauToggle.Parent = rootFrame

luauToggle.MouseButton1Click:Connect(function()
    state.allowLuauExecution = not state.allowLuauExecution
    luauToggle.Text = "Allow Remote Luau Execution: " .. (if state.allowLuauExecution then "ON" else "OFF")
    luauToggle.BackgroundColor3 = if state.allowLuauExecution
        then Color3.fromRGB(150, 90, 40)
        else Color3.fromRGB(60, 60, 68)
end)

local connectButton = Instance.new("TextButton")
connectButton.Size = UDim2.new(1, 0, 0, 34)
connectButton.BackgroundColor3 = Color3.fromRGB(45, 125, 210)
connectButton.TextColor3 = Color3.fromRGB(255, 255, 255)
connectButton.Font = Enum.Font.SourceSansBold
connectButton.TextSize = 15
connectButton.Text = "Pair & Connect"
connectButton.Parent = rootFrame

updateUiStatus = function(text: string, color: Color3?)
    statusLabel.Text = "Status: " .. text
    if color then
        statusLabel.TextColor3 = color
    end
    connectButton.Text = if state.connected then "Disconnect" else "Pair & Connect"
    connectButton.BackgroundColor3 = if state.connected
        then Color3.fromRGB(185, 65, 65)
        else Color3.fromRGB(45, 125, 210)
end

connectButton.MouseButton1Click:Connect(function()
    if state.connected then
        disconnectBridge(true)
        return
    end
    if state.connecting then
        return
    end

    local bridgeUrl = normalizeUrl(urlBox.Text)
    local pairingToken = string.gsub(tokenBox.Text, "^%s*(.-)%s*$", "%1")
    if bridgeUrl == "" or not string.match(bridgeUrl, "^https?://") then
        updateUiStatus("Enter a valid https:// Bridge URL", Color3.fromRGB(235, 130, 90))
        return
    end
    if pairingToken == "" then
        updateUiStatus("Enter a short-lived Pairing Token", Color3.fromRGB(235, 130, 90))
        return
    end

    state.bridgeUrl = bridgeUrl
    plugin:SetSetting(SETTING_BRIDGE_URL, bridgeUrl)
    state.connecting = true
    updateUiStatus("Pairing...", Color3.fromRGB(235, 195, 80))

    task.spawn(function()
        local ok, statusCode, data = httpJson("POST", "/api/bridge/pair", {
            studioName = "Roblox Studio",
            placeId = game.PlaceId,
            placeName = game.Name,
            studioVersion = version(),
            pluginVersion = PLUGIN_VERSION,
            capabilities = {
                "inspect_instance",
                "search_game_tree",
                "script_read",
                "script_edit",
                "execute_luau",
                "start_stop_play",
                "get_selected_instance",
                "get_game_services",
                "create_instance",
                "delete_instance",
                "set_instance_property",
                "get_script_errors",
                "get_output_logs",
                "capture_map_snapshot",
                "set_camera",
            },
        }, pairingToken)

        state.connecting = false
        tokenBox.Text = ""

        if not ok or not data or not data.ok then
            local msg = if data and data.error and data.error.message
                then tostring(data.error.message)
                else ("HTTP " .. tostring(statusCode))
            warn("[Roblox MCP] Pairing failed: " .. msg)
            updateUiStatus("Pairing failed: " .. msg, Color3.fromRGB(220, 95, 95))
            return
        end

        state.sessionId = tostring(data.sessionId)
        state.sessionToken = tostring(data.sessionToken)
        state.pollIntervalSec = math.max(0.25, (tonumber(data.pollIntervalMs) or 500) / 1000)
        state.heartbeatIntervalSec = math.max(5, (tonumber(data.heartbeatIntervalMs) or 15000) / 1000)
        state.backoffSec = 1
        state.connected = true
        state.pollGeneration += 1

        print(string.format("[Roblox MCP] Connected! Session ID: %s", state.sessionId))
        updateUiStatus("Connected (" .. state.sessionId .. ")", Color3.fromRGB(95, 210, 130))
        startLoops(state.pollGeneration)
    end)
end)

toggleButton.Click:Connect(function()
    widget.Enabled = not widget.Enabled
    toggleButton:SetActive(widget.Enabled)
end)

plugin.Unloading:Connect(function()
    disconnectBridge(true)
    if messageOutConn then
        messageOutConn:Disconnect()
    end
    if scriptErrorConn then
        scriptErrorConn:Disconnect()
    end
end)
