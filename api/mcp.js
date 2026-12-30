import { createServer } from "../src/mcp-server.js";

const server = createServer();

export default async function handler(req, res) {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, mcp-session-id, mcp-protocol-version");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();

  const auth = req.headers.authorization || "";
  const expected = process.env.MCP_AUTH_TOKEN;
  if (!expected || auth !== `Bearer ${expected}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  // Stateless request handling for serverless HTTP. Tool calls that need a live
  // Studio session are explicitly rejected until a durable bridge is configured.
  try {
    const response = await server.handleRequest(req);
    res.status(response.status || 200);
    for (const [key, value] of Object.entries(response.headers || {})) res.setHeader(key, value);
    if (response.body == null) return res.end();
    if (typeof response.body === "string") return res.send(response.body);
    return res.json(response.body);
  } catch (error) {
    return res.status(500).json({ error: "MCP request failed", message: error.message });
  }
}
