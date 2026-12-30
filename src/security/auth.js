import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function hashSecret(secret) {
  return createHash("sha256").update(String(secret), "utf8").digest("hex");
}

export function generateToken(prefix) {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function extractBearerToken(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || "";
  if (typeof header !== "string") return "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

export function verifyMcpAuth(req, config) {
  if (!config.mcpAuthToken || config.mcpAuthToken.length < 16) {
    return {
      ok: false,
      status: 500,
      error: "Server misconfiguration: MCP_AUTH_TOKEN must be configured (minimum 16 characters)."
    };
  }
  const provided = extractBearerToken(req);
  if (!provided) {
    return { ok: false, status: 401, error: "Unauthorized: missing Bearer token." };
  }
  if (!constantTimeEqual(provided, config.mcpAuthToken)) {
    return { ok: false, status: 401, error: "Unauthorized: invalid Bearer token." };
  }
  return { ok: true };
}

export function getClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

export function applyCorsHeaders(req, res, config) {
  const origin = req.headers?.origin;
  const allowAny = config.allowedOrigins.includes("*");
  if (allowAny) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  } else if (origin && config.allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader(
    "Access-Control-Allow-Headers",
    "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, x-roblox-session-id"
  );
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
}

export async function enforceRateLimit(store, key, config) {
  const result = await store.incrementRateLimit(
    key,
    config.rateLimitWindowMs,
    config.rateLimitMaxRequests
  );
  return result;
}
