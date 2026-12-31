import { randomBytes, randomUUID } from "node:crypto";
import { constantTimeEqual, generateToken, hashSecret } from "../security/auth.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BridgeError extends Error {
  constructor(message, status = 400, code = "BRIDGE_ERROR") {
    super(message);
    this.name = "BridgeError";
    this.status = status;
    this.code = code;
  }
}

export class BridgeService {
  constructor({ store, config, logger }) {
    this.store = store;
    this.config = config;
    this.logger = logger;
  }

  async createPairingToken({ label = "Roblox Studio", ttlMs } = {}) {
    const effectiveTtl = Math.min(
      Math.max(Number(ttlMs) || this.config.pairingTokenTtlMs, 30_000),
      60 * 60 * 1000
    );
    const pairingToken = generateToken("rblx_pair");
    const tokenHash = hashSecret(pairingToken);
    const now = Date.now();
    const record = {
      tokenHash,
      label: String(label).slice(0, 120),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + effectiveTtl).toISOString()
    };
    await this.store.setJson(`pair:${tokenHash}`, record, effectiveTtl);
    this.logger?.info("pairing_token_created", { label: record.label, expiresAt: record.expiresAt });
    return {
      pairingToken,
      label: record.label,
      expiresAt: record.expiresAt,
      ttlMs: effectiveTtl
    };
  }

  async pairStudio({
    pairingToken,
    studioName = "Roblox Studio",
    placeId = 0,
    placeName = "Untitled Place",
    studioVersion = "unknown",
    pluginVersion = "1.0.0",
    bridgeUrl = "",
    capabilities = []
  }) {
    if (!pairingToken || typeof pairingToken !== "string") {
      throw new BridgeError("Missing pairing token.", 401, "INVALID_PAIRING_TOKEN");
    }
    const tokenHash = hashSecret(pairingToken);
    const record = await this.store.takeJson(`pair:${tokenHash}`);
    if (!record) {
      throw new BridgeError(
        "Pairing token is invalid, expired, or already used. Generate a new pairing token.",
        401,
        "INVALID_PAIRING_TOKEN"
      );
    }

    const sessionId = `sess_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const sessionToken = generateToken("rblx_sess");
    const now = Date.now();
    const expiresAt = new Date(now + this.config.sessionTtlMs).toISOString();

    const session = {
      sessionId,
      tokenHash: hashSecret(sessionToken),
      label: record.label,
      studioName: String(studioName).slice(0, 120),
      placeId: Number(placeId) || 0,
      placeName: String(placeName).slice(0, 200),
      studioVersion: String(studioVersion).slice(0, 64),
      pluginVersion: String(pluginVersion).slice(0, 32),
      bridgeUrl: typeof bridgeUrl === "string" && /^https?:\/\//i.test(bridgeUrl.trim()) ? bridgeUrl.trim().replace(/\/+$/, "").slice(0, 256) : "",
      capabilities: Array.isArray(capabilities) ? capabilities.slice(0, 50).map(String) : [],
      connectedAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt,
      isPlaying: false,
      status: "connected"
    };

    await this.store.setJson(`session:${sessionId}`, session, this.config.sessionTtlMs);
    this.logger?.info("studio_session_paired", {
      sessionId,
      placeId: session.placeId,
      placeName: session.placeName
    });

    return {
      sessionId,
      sessionToken,
      expiresAt,
      pollIntervalMs: 500,
      heartbeatIntervalMs: 15_000,
      session: this.toPublicSession(session)
    };
  }

  toPublicSession(session) {
    if (!session) return null;
    const { tokenHash, ...pub } = session;
    const lastSeenAgeMs = Date.now() - Date.parse(session.lastSeenAt || session.connectedAt);
    return {
      ...pub,
      online: lastSeenAgeMs < 120_000,
      lastSeenAgeMs
    };
  }

  async authenticateStudio(sessionId, sessionToken) {
    if (!sessionId || !sessionToken) {
      throw new BridgeError("Missing Studio session ID or session token.", 401, "UNAUTHORIZED_STUDIO");
    }
    const session = await this.store.getJson(`session:${sessionId}`);
    if (!session) {
      throw new BridgeError("Studio session not found or expired. Re-pair the plugin.", 401, "SESSION_EXPIRED");
    }
    const providedHash = hashSecret(sessionToken);
    if (!constantTimeEqual(providedHash, session.tokenHash)) {
      throw new BridgeError("Invalid Studio session token.", 401, "UNAUTHORIZED_STUDIO");
    }
    return session;
  }

  async heartbeat(sessionId, sessionToken, metadata = {}) {
    const session = await this.authenticateStudio(sessionId, sessionToken);
    const now = Date.now();
    const updated = {
      ...session,
      placeId: metadata.placeId !== undefined ? Number(metadata.placeId) || 0 : session.placeId,
      placeName: metadata.placeName ? String(metadata.placeName).slice(0, 200) : session.placeName,
      isPlaying: typeof metadata.isPlaying === "boolean" ? metadata.isPlaying : session.isPlaying,
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.config.sessionTtlMs).toISOString(),
      status: "connected"
    };
    await this.store.setJson(`session:${sessionId}`, updated, this.config.sessionTtlMs);
    return this.toPublicSession(updated);
  }

  async disconnectSession(sessionId) {
    await this.store.deleteKey(`session:${sessionId}`);
    this.logger?.info("studio_session_disconnected", { sessionId });
    return { disconnected: true, sessionId };
  }

  async getSession(sessionId) {
    const session = await this.store.getJson(`session:${sessionId}`);
    return this.toPublicSession(session);
  }

  async listSessions() {
    const keys = await this.store.listKeysByPrefix("session:");
    const sessions = [];
    for (const key of keys) {
      const s = await this.store.getJson(key);
      if (s) sessions.push(this.toPublicSession(s));
    }
    sessions.sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    return sessions;
  }

  async resolveTargetSession(requestedSessionId) {
    if (requestedSessionId) {
      const session = await this.store.getJson(`session:${requestedSessionId}`);
      if (!session) {
        throw new BridgeError(
          `Studio session '${requestedSessionId}' was not found or has expired.`,
          404,
          "SESSION_NOT_FOUND"
        );
      }
      return this.toPublicSession(session);
    }

    const sessions = await this.listSessions();
    if (sessions.length === 0) {
      throw new BridgeError(
        "No Roblox Studio session is paired. Generate a pairing token via POST /api/bridge/pairing-token and pair the Roblox Studio plugin first.",
        409,
        "NO_STUDIO_SESSION"
      );
    }
    if (sessions.length > 1) {
      const ids = sessions.map((s) => `${s.sessionId} (${s.placeName})`).join(", ");
      throw new BridgeError(
        `Multiple Studio sessions are connected (${ids}). Specify sessionId explicitly to maintain session isolation.`,
        409,
        "AMBIGUOUS_SESSION"
      );
    }
    return sessions[0];
  }

  async pollCommands(sessionId, sessionToken, { maxCommands = 10, waitMs = 0 } = {}) {
    const session = await this.authenticateStudio(sessionId, sessionToken);
    const now = Date.now();
    await this.store.setJson(
      `session:${sessionId}`,
      {
        ...session,
        lastSeenAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.config.sessionTtlMs).toISOString()
      },
      this.config.sessionTtlMs
    );

    const boundedWait = Math.min(Math.max(Number(waitMs) || 0, 0), this.config.maxPollWaitMs);
    const boundedMax = Math.min(Math.max(Number(maxCommands) || 10, 1), 25);
    const deadline = Date.now() + boundedWait;

    while (true) {
      const commands = await this.store.dequeueCommands(sessionId, boundedMax);
      if (commands.length > 0 || Date.now() >= deadline) {
        return commands;
      }
      await sleep(150);
    }
  }

  async submitResult(sessionId, sessionToken, { commandId, ok, result, error, durationMs }) {
    await this.authenticateStudio(sessionId, sessionToken);
    if (!commandId || typeof commandId !== "string") {
      throw new BridgeError("Missing commandId.", 400, "INVALID_COMMAND_ID");
    }

    const meta = await this.store.getJson(`cmd_meta:${commandId}`);
    if (!meta) {
      throw new BridgeError("Command not found or already expired.", 404, "COMMAND_NOT_FOUND");
    }
    if (meta.sessionId !== sessionId) {
      throw new BridgeError(
        "Forbidden: command does not belong to this Studio session.",
        403,
        "SESSION_ISOLATION_VIOLATION"
      );
    }

    const record = {
      commandId,
      sessionId,
      ok: Boolean(ok),
      result: result ?? null,
      error: error ? String(error) : null,
      durationMs: Number(durationMs) || 0,
      completedAt: new Date().toISOString()
    };

    await this.store.setJson(`cmd_result:${commandId}`, record, 120_000);
    this.logger?.info("command_result_submitted", {
      sessionId,
      commandId,
      tool: meta.tool,
      ok: record.ok,
      durationMs: record.durationMs
    });
    return record;
  }

  async executeCommand({ sessionId, tool, args = {}, timeoutMs }) {
    const target = await this.resolveTargetSession(sessionId);
    const effectiveTimeout = Math.min(
      Math.max(Number(timeoutMs) || this.config.commandTimeoutMs, 200),
      25_000
    );
    const commandId = `cmd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = Date.now();

    const command = {
      commandId,
      sessionId: target.sessionId,
      tool,
      args,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + effectiveTimeout + 5000).toISOString()
    };

    await this.store.setJson(
      `cmd_meta:${commandId}`,
      { commandId, sessionId: target.sessionId, tool, createdAt: command.createdAt },
      effectiveTimeout + 30_000
    );
    await this.store.enqueueCommand(target.sessionId, command, effectiveTimeout + 10_000);

    this.logger?.info("command_enqueued", {
      sessionId: target.sessionId,
      commandId,
      tool,
      timeoutMs: effectiveTimeout
    });

    const deadline = Date.now() + effectiveTimeout;
    while (Date.now() < deadline) {
      const res = await this.store.getJson(`cmd_result:${commandId}`);
      if (res) {
        await this.store.deleteKey(`cmd_result:${commandId}`);
        await this.store.deleteKey(`cmd_meta:${commandId}`);
        return {
          ...res,
          session: target
        };
      }
      await sleep(100);
    }

    throw new BridgeError(
      `Timed out after ${effectiveTimeout}ms waiting for Roblox Studio session '${target.sessionId}' to complete '${tool}'. Ensure the Roblox Studio plugin is running and connected.`,
      504,
      "COMMAND_TIMEOUT"
    );
  }

  async storeRenderImage(pngBuffer, { ttlMs, meta = {} } = {}) {
    if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
      throw new BridgeError("Render PNG buffer is empty.", 400, "INVALID_RENDER_IMAGE");
    }
    const effectiveTtl = Math.min(
      Math.max(Number(ttlMs) || this.config.renderImageTtlMs || 15 * 60 * 1000, 60_000),
      60 * 60 * 1000
    );
    const renderId = `rnd_${randomBytes(16).toString("hex")}`;
    const now = Date.now();
    const expiresAt = new Date(now + effectiveTtl).toISOString();
    await this.store.setJson(
      `render:${renderId}`,
      {
        renderId,
        mimeType: "image/png",
        bytes: pngBuffer.length,
        base64: pngBuffer.toString("base64"),
        createdAt: new Date(now).toISOString(),
        expiresAt,
        meta
      },
      effectiveTtl
    );
    return { renderId, expiresAt, ttlMs: effectiveTtl };
  }

  async getRenderImage(renderId) {
    if (!renderId || typeof renderId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(renderId)) {
      return null;
    }
    const record = await this.store.getJson(`render:${renderId}`);
    if (!record || typeof record.base64 !== "string") {
      return null;
    }
    return {
      renderId: record.renderId || renderId,
      mimeType: record.mimeType || "image/png",
      bytes: record.bytes || 0,
      buffer: Buffer.from(record.base64, "base64"),
      createdAt: record.createdAt || null,
      expiresAt: record.expiresAt || null
    };
  }
}
