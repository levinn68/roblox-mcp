const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const REDACT_KEYS = new Set([
  "authorization",
  "token",
  "pairingtoken",
  "sessiontoken",
  "mcp_auth_token",
  "secret",
  "apikey",
  "service_role_key",
  "upstash_redis_rest_token"
]);

function sanitizeValue(value, depth = 0) {
  if (depth > 5) return "[Truncated]";
  if (value == null) return value;
  if (typeof value === "string") {
    if (/^Bearer\s+/i.test(value)) return "Bearer [REDACTED]";
    if (/^rblx_(pair|sess)_/i.test(value)) return "[REDACTED_TOKEN]";
    return value.length > 500 ? `${value.slice(0, 500)}...[truncated]` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACT_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function createLogger(level = process.env.LOG_LEVEL || "info", options = {}) {
  const minLevel = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  const stderrOnly = Boolean(options.stderrOnly || process.env.MCP_STDIO_MODE === "1");

  function emit(lvl, msg, meta = {}) {
    if ((LEVELS[lvl] ?? LEVELS.info) < minLevel) return;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      service: "roblox-mcp",
      msg,
      ...sanitizeValue(meta)
    };
    const line = JSON.stringify(entry);
    if (stderrOnly || lvl === "error") {
      console.error(line);
    } else if (lvl === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta)
  };
}
