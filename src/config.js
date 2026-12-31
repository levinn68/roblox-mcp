export const SERVICE_NAME = "roblox-studio-mcp";
export const SERVICE_VERSION = "1.4.0";

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getConfig(env = process.env) {
  const isVercel = Boolean(env.VERCEL || env.VERCEL_ENV);
  const storeBackend = (env.BRIDGE_STORE_BACKEND || "auto").toLowerCase();

  const rawPublicUrl =
    env.PUBLIC_BASE_URL ||
    env.BRIDGE_PUBLIC_URL ||
    (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : "") ||
    (env.VERCEL_URL ? `https://${env.VERCEL_URL}` : "");
  const publicBaseUrl = rawPublicUrl ? rawPublicUrl.trim().replace(/\/+$/, "") : "";

  return {
    serviceName: SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    port: parsePositiveInt(env.PORT, 3000),
    isVercel,
    publicBaseUrl,
    mcpAuthToken: env.MCP_AUTH_TOKEN || "",
    openCloudApiKey: (env.ROBLOX_OPEN_CLOUD_API_KEY || "").trim(),
    creatorUserId: (env.ROBLOX_CREATOR_USER_ID || "").trim(),
    creatorGroupId: (env.ROBLOX_CREATOR_GROUP_ID || "").trim(),
    allowedOrigins: (env.ALLOWED_ORIGINS || "*")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    storeBackend,
    allowEphemeralStore: env.ALLOW_EPHEMERAL_STORE === "true",
    upstashUrl: env.UPSTASH_REDIS_REST_URL || "",
    upstashToken: env.UPSTASH_REDIS_REST_TOKEN || "",
    supabaseUrl: env.SUPABASE_URL || "",
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || "",
    pairingTokenTtlMs: parsePositiveInt(env.PAIRING_TOKEN_TTL_MS, 10 * 60 * 1000),
    sessionTtlMs: parsePositiveInt(env.SESSION_TTL_MS, 24 * 60 * 60 * 1000),
    renderImageTtlMs: parsePositiveInt(env.RENDER_IMAGE_TTL_MS, 15 * 60 * 1000),
    commandTimeoutMs: parsePositiveInt(env.COMMAND_TIMEOUT_MS, 20 * 1000),
    maxPollWaitMs: Math.min(parsePositiveInt(env.MAX_POLL_WAIT_MS, 4000), 10000),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60 * 1000),
    rateLimitMaxRequests: parsePositiveInt(env.RATE_LIMIT_MAX_REQUESTS, 120),
    logLevel: (env.LOG_LEVEL || "info").toLowerCase()
  };
}
