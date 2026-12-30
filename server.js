import http from "node:http";
import { randomUUID } from "node:crypto";

const port = Number(process.env.PORT || 3000);
const token = process.env.MCP_AUTH_TOKEN;
if (!token) throw new Error("MCP_AUTH_TOKEN is required");

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "roblox-mcp", requestId: randomUUID() }));
  }
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }
  res.writeHead(501, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "Local development transport adapter is not configured yet." }));
});
server.listen(port, "0.0.0.0", () => console.log(`Roblox MCP listening on ${port}`));
