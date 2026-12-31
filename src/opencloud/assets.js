const OPEN_CLOUD_BASE = "https://apis.roblox.com/assets/v1";

const MIME_BY_EXT = {
  ".fbx": "model/fbx",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg"
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function inferFilenameAndMime(fileUrl, fallbackName = "asset", assetType = "Model", explicitMime = "") {
  let ext = "";
  if (fileUrl) {
    try {
      const pathname = new URL(fileUrl).pathname || "";
      const m = pathname.match(/(\.[a-z0-9]{2,5})$/i);
      if (m) ext = m[1].toLowerCase();
    } catch {
      // ignore invalid URL
    }
  }
  if (!ext) {
    if (explicitMime === "model/gltf-binary") ext = ".glb";
    else if (explicitMime === "image/png") ext = ".png";
    else if (explicitMime === "image/jpeg") ext = ".jpg";
    else if (assetType === "Image" || assetType === "Decal") ext = ".png";
    else ext = ".fbx";
  }
  const safeBase = String(fallbackName || "asset").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 48) || "asset";
  const filename = safeBase.endsWith(ext) ? safeBase : `${safeBase}${ext}`;
  const mimeType = explicitMime || MIME_BY_EXT[ext] || (assetType === "Model" ? "model/fbx" : "application/octet-stream");
  return { filename, mimeType, ext };
}

export async function downloadAssetBuffer(fileUrl, maxBytes = 25 * 1024 * 1024) {
  let parsed;
  try {
    parsed = new URL(fileUrl);
  } catch {
    throw new Error("Invalid fileUrl: must be a valid https:// URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Invalid fileUrl protocol: only http/https URLs are supported.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(fileUrl, { signal: controller.signal, redirect: "follow" });
    if (!res.ok) {
      throw new Error(`Failed downloading asset from fileUrl (HTTP ${res.status}).`);
    }
    const contentLength = Number(res.headers.get("content-length") || 0);
    if (contentLength > maxBytes) {
      throw new Error(`Asset file too large (${contentLength} bytes; max ${maxBytes} bytes).`);
    }
    const arr = new Uint8Array(await res.arrayBuffer());
    if (arr.byteLength === 0) {
      throw new Error("Downloaded asset file is empty.");
    }
    if (arr.byteLength > maxBytes) {
      throw new Error(`Asset file too large (${arr.byteLength} bytes; max ${maxBytes} bytes).`);
    }
    const headerMime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    return { buffer: Buffer.from(arr), headerMime };
  } finally {
    clearTimeout(timer);
  }
}

export async function uploadAssetToOpenCloud({
  apiKey,
  creatorUserId,
  creatorGroupId,
  assetType = "Model",
  displayName,
  description = "Uploaded via Roblox Studio MCP",
  buffer,
  filename,
  mimeType,
  pollTimeoutMs = 22_000
}) {
  if (!apiKey) {
    throw new Error("ROBLOX_OPEN_CLOUD_API_KEY is not configured on the server.");
  }
  const creator = creatorGroupId
    ? { groupId: String(creatorGroupId) }
    : creatorUserId
      ? { userId: String(creatorUserId) }
      : null;
  if (!creator) {
    throw new Error("Set ROBLOX_CREATOR_USER_ID or ROBLOX_CREATOR_GROUP_ID on the server.");
  }

  const requestMetadata = {
    assetType,
    displayName: String(displayName || "MCP_Asset").slice(0, 50),
    description: String(description || "Uploaded via Roblox Studio MCP").slice(0, 1000),
    creationContext: { creator }
  };

  const form = new FormData();
  form.append("request", JSON.stringify(requestMetadata));
  form.append("fileContent", new Blob([buffer], { type: mimeType }), filename);

  const uploadRes = await fetch(`${OPEN_CLOUD_BASE}/assets`, {
    method: "POST",
    headers: { "x-api-key": apiKey },
    body: form
  });

  const uploadBody = await uploadRes.json().catch(async () => ({ message: await uploadRes.text().catch(() => "") }));
  if (!uploadRes.ok) {
    throw new Error(
      `Roblox Open Cloud upload failed (HTTP ${uploadRes.status}): ${uploadBody?.message || JSON.stringify(uploadBody).slice(0, 300)}`
    );
  }

  const operationPath = uploadBody.path || (uploadBody.operationId ? `operations/${uploadBody.operationId}` : "");
  if (uploadBody.done && uploadBody.response?.assetId) {
    return {
      done: true,
      operationPath,
      assetId: String(uploadBody.response.assetId),
      response: uploadBody.response
    };
  }
  if (!operationPath) {
    throw new Error(`Unexpected Open Cloud response (missing operation path): ${JSON.stringify(uploadBody).slice(0, 300)}`);
  }

  return pollOpenCloudOperation({ apiKey, operationPath, pollTimeoutMs });
}

export async function pollOpenCloudOperation({ apiKey, operationPath, pollTimeoutMs = 22_000 }) {
  if (!apiKey) {
    throw new Error("ROBLOX_OPEN_CLOUD_API_KEY is not configured on the server.");
  }
  const normalizedPath = String(operationPath || "").replace(/^\/+/, "");
  if (!normalizedPath.startsWith("operations/")) {
    throw new Error("Invalid operationPath: expected 'operations/<id>'.");
  }

  const deadline = Date.now() + Math.min(Math.max(Number(pollTimeoutMs) || 20_000, 1000), 45_000);
  while (true) {
    const res = await fetch(`${OPEN_CLOUD_BASE}/${normalizedPath}`, {
      method: "GET",
      headers: { "x-api-key": apiKey }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Open Cloud operation poll failed (HTTP ${res.status}): ${data?.message || JSON.stringify(data).slice(0, 300)}`);
    }
    if (data.done) {
      if (data.error) {
        throw new Error(`Open Cloud asset processing error: ${data.error.message || JSON.stringify(data.error)}`);
      }
      const assetId = data.response?.assetId ? String(data.response.assetId) : null;
      return {
        done: true,
        operationPath: normalizedPath,
        assetId,
        response: data.response || null
      };
    }
    if (Date.now() >= deadline) {
      return {
        done: false,
        operationPath: normalizedPath,
        assetId: null,
        response: null
      };
    }
    await sleep(1500);
  }
}

export function buildInsertAssetLuau({
  assetId,
  parentPath = "Workspace",
  name = "",
  position = null,
  rotationDeg = null,
  scale = null,
  anchor = true
}) {
  const numericId = Number.parseInt(String(assetId).replace(/[^0-9]/g, ""), 10);
  if (!Number.isFinite(numericId) || numericId <= 0) {
    throw new Error(`Invalid numeric Roblox assetId: '${assetId}'`);
  }
  const safeParent = JSON.stringify(String(parentPath || "Workspace"));
  const safeName = JSON.stringify(String(name || ""));
  const hasPos = position && typeof position.x === "number" && typeof position.y === "number" && typeof position.z === "number";
  const hasRot = rotationDeg && typeof rotationDeg.x === "number" && typeof rotationDeg.y === "number" && typeof rotationDeg.z === "number";
  const hasScale = typeof scale === "number" && Number.isFinite(scale) && scale > 0 && scale !== 1;

  return `
local InsertService = game:GetService("InsertService")
local function resolvePath(pathStr)
  local current = game
  for seg in string.gmatch(pathStr, "[^%.]+") do
    if seg ~= "game" then
      local nextInst = current:FindFirstChild(seg)
      if not nextInst and current == game then
        local ok, svc = pcall(function() return game:GetService(seg) end)
        if ok then nextInst = svc end
      end
      if not nextInst then error("Parent path not found: " .. pathStr .. " (missing " .. seg .. ")") end
      current = nextInst
    end
  end
  return current
end

local parentInst = resolvePath(${safeParent})
local container = InsertService:LoadAsset(${numericId})
local children = container:GetChildren()
local target
if #children == 1 then
  target = children[1]
  target.Parent = parentInst
  container:Destroy()
else
  container.Name = (${safeName} ~= "" and ${safeName}) or ("Asset_" .. tostring(${numericId}))
  container.Parent = parentInst
  target = container
end

if ${safeName} ~= "" then
  target.Name = ${safeName}
end

if ${anchor ? "true" : "false"} then
  if target:IsA("BasePart") then target.Anchored = true end
  for _, d in ipairs(target:GetDescendants()) do
    if d:IsA("BasePart") then d.Anchored = true end
  end
end

${hasScale ? `if target:IsA("Model") and target.ScaleTo then pcall(function() target:ScaleTo(${scale}) end) end` : ""}
${
  hasPos || hasRot
    ? `
local cf = CFrame.new(${hasPos ? `${position.x}, ${position.y}, ${position.z}` : "0, 0, 0"}) * CFrame.Angles(${
        hasRot
          ? `math.rad(${rotationDeg.x}), math.rad(${rotationDeg.y}), math.rad(${rotationDeg.z})`
          : "0, 0, 0"
      })
if target:IsA("Model") then
  target:PivotTo(cf)
elseif target:IsA("BasePart") then
  target.CFrame = cf
end`
    : ""
}

local meshCount = 0
local partCount = 0
if target:IsA("BasePart") then
  partCount = 1
  if target:IsA("MeshPart") then meshCount = 1 end
end
for _, d in ipairs(target:GetDescendants()) do
  if d:IsA("BasePart") then
    partCount += 1
    if d:IsA("MeshPart") then meshCount += 1 end
  end
end

return {
  inserted = true,
  assetId = ${numericId},
  name = target.Name,
  className = target.ClassName,
  fullName = target:GetFullName(),
  partCount = partCount,
  meshPartCount = meshCount
}
`.trim();
}
