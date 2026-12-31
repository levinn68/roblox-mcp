import { getConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createBridgeStore } from "../bridge/store.js";
import { BridgeError, BridgeService } from "../bridge/service.js";
import {
  buildInsertAssetLuau,
  inferFilenameAndMime,
  uploadAssetToOpenCloud
} from "../opencloud/assets.js";
import {
  applyCorsHeaders,
  enforceRateLimit,
  extractBearerToken,
  getClientIp,
  verifyMcpAuth
} from "../security/auth.js";

let cachedRuntime = null;

export function getRuntime(overrides = {}) {
  if (overrides.store || overrides.config || overrides.env) {
    const config = overrides.config || getConfig(overrides.env || process.env);
    const logger = overrides.logger || createLogger(config.logLevel);
    const store = overrides.store || createBridgeStore(config);
    const bridge = new BridgeService({ store, config, logger });
    return { config, logger, store, bridge };
  }
  if (!cachedRuntime) {
    const config = getConfig(process.env);
    const logger = createLogger(config.logLevel);
    const store = createBridgeStore(config);
    const bridge = new BridgeService({ store, config, logger });
    cachedRuntime = { config, logger, store, bridge };
  }
  return cachedRuntime;
}

export function resetRuntimeCache() {
  cachedRuntime = null;
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

export async function readJsonBody(req, maxBytes = 1024 * 1024) {
  if (req.body !== undefined) {
    if (typeof req.body === "string") {
      if (!req.body.trim()) return {};
      return JSON.parse(req.body);
    }
    return req.body || {};
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new BridgeError("Request payload too large.", 413, "PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new BridgeError("Invalid JSON request body.", 400, "INVALID_JSON"));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

export async function readRawBuffer(req, maxBytes = 4.4 * 1024 * 1024) {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      throw new BridgeError("Asset payload too large.", 413, "PAYLOAD_TOO_LARGE");
    }
    return req.body;
  }
  if (typeof req.body === "string") {
    const buf = Buffer.from(req.body, "binary");
    if (buf.length > maxBytes) {
      throw new BridgeError("Asset payload too large.", 413, "PAYLOAD_TOO_LARGE");
    }
    return buf;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bufChunk.length;
      if (total > maxBytes) {
        reject(new BridgeError("Asset payload too large.", 413, "PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(bufChunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err) => reject(err));
  });
}

export function parseQuery(req) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  return Object.fromEntries(urlObj.searchParams.entries());
}

export async function handleHealthRequest(req, res, runtime = getRuntime()) {
  const { config, store, bridge } = runtime;
  applyCorsHeaders(req, res, config);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "GET") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  try {
    const sessions = await bridge.listSessions();
    return sendJson(res, 200, {
      ok: true,
      service: config.serviceName,
      version: config.serviceVersion,
      storeBackend: store.backend,
      durable: store.durable,
      activeSessions: sessions.length,
      onlineSessions: sessions.filter((s) => s.online).length,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return sendJson(res, 503, {
      ok: false,
      service: config.serviceName,
      error: err?.message || "Bridge store health check failed"
    });
  }
}

export async function handleBridgeAction(req, res, action, runtime = getRuntime()) {
  const { config, store, bridge, logger } = runtime;
  applyCorsHeaders(req, res, config);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  const ip = getClientIp(req);
  const rl = await enforceRateLimit(store, `bridge:${action}:${ip}`, config);
  res.setHeader("X-RateLimit-Limit", String(rl.limit));
  res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
  if (!rl.allowed) {
    return sendJson(
      res,
      429,
      { ok: false, error: { code: "RATE_LIMITED", message: "Too many requests. Slow down." } },
      { "Retry-After": String(rl.retryAfterSec) }
    );
  }

  try {
    if (action === "pairing-token") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const auth = verifyMcpAuth(req, config);
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
      const body = await readJsonBody(req);
      const tokenInfo = await bridge.createPairingToken({
        label: body.label || "Roblox Studio",
        ttlMs: body.ttlMs
      });
      return sendJson(res, 201, { ok: true, ...tokenInfo });
    }

    if (action === "sessions") {
      const auth = verifyMcpAuth(req, config);
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

      if (req.method === "GET") {
        const sessions = await bridge.listSessions();
        return sendJson(res, 200, { ok: true, sessions });
      }
      if (req.method === "DELETE") {
        const query = parseQuery(req);
        const body = await readJsonBody(req).catch(() => ({}));
        const sessionId = query.sessionId || body.sessionId;
        if (!sessionId) {
          return sendJson(res, 400, { ok: false, error: "sessionId is required" });
        }
        const out = await bridge.disconnectSession(sessionId);
        return sendJson(res, 200, { ok: true, ...out });
      }
      return sendJson(res, 405, { ok: false, error: "GET or DELETE required" });
    }

    if (action === "render") {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "GET required" });
      const query = parseQuery(req);
      const rawId = String(query.id || "").replace(/\.png$/i, "");
      if (!rawId) {
        return sendJson(res, 400, { ok: false, error: "id query parameter is required" });
      }
      const rendered = await bridge.getRenderImage(rawId);
      if (!rendered) {
        return sendJson(res, 404, { ok: false, error: "Rendered map image not found or expired." });
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", rendered.mimeType || "image/png");
      res.setHeader("Content-Length", String(rendered.buffer.length));
      res.setHeader("Cache-Control", "private, max-age=300");
      return res.end(rendered.buffer);
    }

    if (action === "upload-asset") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const query = parseQuery(req);
      const token = String(query.token || "").trim();
      if (!token || !/^[a-f0-9]{24,96}$/i.test(token)) {
        return sendJson(res, 400, { ok: false, error: "Valid one-time upload token is required." });
      }
      if (!config.openCloudApiKey || !(config.creatorUserId || config.creatorGroupId)) {
        return sendJson(res, 503, { ok: false, error: "Roblox Open Cloud is not configured on this server." });
      }

      const slot = await store.takeJson(`upload_slot:${token}`);
      if (!slot) {
        return sendJson(res, 404, { ok: false, error: "Upload slot not found, expired, or already used." });
      }

      const buffer = await readRawBuffer(req);
      if (!buffer || buffer.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Empty asset body." });
      }

      const headerMime = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
      const inferred = inferFilenameAndMime(
        slot.filename ? `https://local.invalid/${slot.filename}` : "",
        slot.name,
        slot.assetType || "Model",
        slot.mimeType || (headerMime && headerMime !== "application/octet-stream" ? headerMime : "")
      );

      const upload = await uploadAssetToOpenCloud({
        apiKey: config.openCloudApiKey,
        creatorUserId: config.creatorUserId,
        creatorGroupId: config.creatorGroupId,
        assetType: slot.assetType || "Model",
        displayName: slot.name,
        description: slot.description || "Uploaded via Roblox Studio MCP",
        buffer,
        filename: inferred.filename,
        mimeType: inferred.mimeType,
        pollTimeoutMs: slot.pollTimeoutMs || 25000
      });

      if (!upload.done || !upload.assetId) {
        return sendJson(res, 202, {
          ok: true,
          pending: true,
          operationPath: upload.operationPath,
          assetType: slot.assetType || "Model",
          name: slot.name,
          filename: inferred.filename,
          bytes: buffer.length,
          hint: "Roblox Open Cloud is still processing this asset. Call check_asset_upload with operationPath."
        });
      }

      let inserted = false;
      let studioSessionId = null;
      let studioResult = null;
      let studioError = null;

      if (slot.insertIntoStudio !== false && (slot.assetType || "Model") === "Model") {
        const code = buildInsertAssetLuau({
          assetId: upload.assetId,
          parentPath: slot.parentPath || "Workspace",
          name: slot.name || "",
          position: slot.position || null,
          rotationDeg: slot.rotationDeg || null,
          scale: slot.scale || null,
          anchor: slot.anchor !== false
        });
        const outcome = await bridge.executeCommand({
          sessionId: slot.sessionId,
          tool: "execute_luau",
          args: { code },
          timeoutMs: slot.timeoutMs
        });
        studioSessionId = outcome.sessionId;
        if (outcome.ok) {
          inserted = true;
          studioResult = outcome.result;
        } else {
          studioError = outcome.error || "InsertService:LoadAsset failed in Roblox Studio.";
        }
      }

      return sendJson(res, 200, {
        ok: true,
        pending: false,
        assetId: upload.assetId,
        assetUrl: `https://create.roblox.com/store/asset/${upload.assetId}`,
        operationPath: upload.operationPath,
        assetType: slot.assetType || "Model",
        name: slot.name,
        filename: inferred.filename,
        mimeType: inferred.mimeType,
        bytes: buffer.length,
        inserted,
        studioSessionId,
        studioResult,
        ...(studioError ? { studioError } : {})
      });
    }

    if (action === "pair") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const body = await readJsonBody(req);
      const pairingToken = extractBearerToken(req) || body.pairingToken || "";
      const paired = await bridge.pairStudio({
        pairingToken,
        studioName: body.studioName || body.studio || "Roblox Studio",
        placeId: body.placeId,
        placeName: body.placeName,
        studioVersion: body.studioVersion,
        pluginVersion: body.pluginVersion,
        bridgeUrl: body.bridgeUrl,
        capabilities: body.capabilities
      });
      return sendJson(res, 200, { ok: true, ...paired });
    }

    const sessionToken = extractBearerToken(req);
    const query = parseQuery(req);
    const headerSessionId = req.headers?.["x-roblox-session-id"];

    if (action === "poll") {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "GET required" });
      const sessionId = String(headerSessionId || query.sessionId || "");
      const waitMs = Number(query.waitMs || 0);
      const maxCommands = Number(query.maxCommands || 10);
      const commands = await bridge.pollCommands(sessionId, sessionToken, { maxCommands, waitMs });
      return sendJson(res, 200, { ok: true, sessionId, commands });
    }

    if (action === "heartbeat") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const body = await readJsonBody(req);
      const sessionId = String(headerSessionId || body.sessionId || query.sessionId || "");
      const session = await bridge.heartbeat(sessionId, sessionToken, body);
      return sendJson(res, 200, { ok: true, session });
    }

    if (action === "result") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const body = await readJsonBody(req);
      const sessionId = String(headerSessionId || body.sessionId || query.sessionId || "");
      const record = await bridge.submitResult(sessionId, sessionToken, {
        commandId: body.commandId,
        ok: body.ok,
        result: body.result,
        error: body.error,
        durationMs: body.durationMs
      });
      return sendJson(res, 200, { ok: true, commandId: record.commandId, accepted: true });
    }

    if (action === "disconnect") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST required" });
      const body = await readJsonBody(req);
      const sessionId = String(headerSessionId || body.sessionId || query.sessionId || "");
      await bridge.authenticateStudio(sessionId, sessionToken);
      const out = await bridge.disconnectSession(sessionId);
      return sendJson(res, 200, { ok: true, ...out });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown bridge action '${action}'` });
  } catch (err) {
    if (err instanceof BridgeError) {
      return sendJson(res, err.status, {
        ok: false,
        error: { code: err.code, message: err.message }
      });
    }
    logger?.error("bridge_action_error", { action, message: err?.message });
    return sendJson(res, 500, {
      ok: false,
      error: { code: "INTERNAL_ERROR", message: err?.message || "Unexpected server error" }
    });
  }
}
