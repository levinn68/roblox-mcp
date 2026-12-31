import { handleMcpHttpRequestWithPairing } from "../src/pairing-tool.js";
import { getRuntime, readJsonBody, sendJson } from "../src/http/runtime.js";
import {
  applyCorsHeaders,
  enforceRateLimit,
  getClientIp,
  verifyMcpAuth
} from "../src/security/auth.js";

export async function handleMcpEndpoint(req, res, runtime = getRuntime()) {
  const { config, store, bridge, logger } = runtime;
  applyCorsHeaders(req, res, config);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  const ip = getClientIp(req);
  const rl = await enforceRateLimit(store, `mcp:${ip}`, config);
  res.setHeader("X-RateLimit-Limit", String(rl.limit));
  res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
  if (!rl.allowed) {
    return sendJson(
      res,
      429,
      {
        jsonrpc: "2.0",
        error: { code: -32029, message: "Rate limit exceeded. Retry later." },
        id: null
      },
      { "Retry-After": String(rl.retryAfterSec) }
    );
  }

  const auth = verifyMcpAuth(req, config);
  if (!auth.ok) {
    return sendJson(res, auth.status, {
      jsonrpc: "2.0",
      error: { code: -32001, message: auth.error },
      id: null
    });
  }

  let parsedBody;
  if (req.method === "POST") {
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.status || 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: err.message || "Parse error" },
        id: null
      });
    }
  }

  await handleMcpHttpRequestWithPairing(req, res, { bridge, config, logger, parsedBody });
}

export default async function handler(req, res) {
  try {
    const runtime = getRuntime();
    return await handleMcpEndpoint(req, res, runtime);
  } catch (err) {
    return sendJson(res, 500, {
      jsonrpc: "2.0",
      error: { code: -32603, message: err?.message || "Server initialization failed" },
      id: null
    });
  }
}
