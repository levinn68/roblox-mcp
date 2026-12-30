# System Architecture

## Overview

Because Roblox Studio runs locally on a developer's machine and cannot expose a public HTTPS endpoint—and because Luau plugins cannot open arbitrary raw WebSocket connections—**Roblox MCP** uses a stateless Streamable HTTP MCP server paired with a durable HTTPS command bridge.

```text
[AI Client / DRIVE STUDIO]
          |
          |  HTTPS POST /mcp (JSON-RPC 2.0, Bearer MCP_AUTH_TOKEN)
          v
[Vercel Serverless Functions: api/mcp.js -> src/mcp-server.js]
          |
          |  Enqueue command + await result
          v
[Durable Bridge Store: Upstash Redis REST or Supabase PostgREST]
          ^
          |  HTTPS Long-Poll /api/bridge/poll & POST /api/bridge/result
          |  (Per-Session Bearer rblx_sess_... + X-Roblox-Session-Id)
          |
[Roblox Studio Plugin: plugin/RobloxConnector.lua]
          |
          |  DataModel, ScriptEditorService, Selection, ChangeHistoryService,
          |  RunService/StudioTestService, LogService, ScriptContext
          v
[Local Roblox Studio Place]
```

## Key Components

### 1. MCP Transport & Tool Layer (`src/mcp-server.js`, `api/mcp.js`)
- Uses `@modelcontextprotocol/sdk` (`McpServer` + `StreamableHTTPServerTransport` in stateless JSON response mode for serverless compatibility).
- Includes a `globalThis.crypto` polyfill from `node:crypto` (`webcrypto`) so Node 18 runtimes work identically to Node 20+.
- Validates every tool argument with **Zod** schemas and enforces `confirm: true` before dispatching `execute_luau`, `script_edit`, or `delete_instance`.

### 2. HTTP Runtime (`src/http/runtime.js`)
- Shared request handler used by both local `server.js` and Vercel serverless entrypoints (`api/mcp.js`, `api/health.js`, `api/bridge/[action].js`).
- Enforces CORS headers, JSON body parsing with size limits, constant-time Bearer token verification, and sliding-window rate limiting with `Retry-After` headers.

### 3. Durable Bridge Service & Store (`src/bridge/service.js`, `src/bridge/store.js`)
- **Pairing Tokens**: Minted by an authenticated admin (`POST /api/bridge/pairing-token`), stored as SHA-256 hashes with a configurable TTL (`PAIRING_TOKEN_TTL_MS`, default 10 minutes), and consumed atomically on first use.
- **Session Isolation**: Each paired Studio instance receives a unique `sessionId` (`sess_...`) and secret `sessionToken` (`rblx_sess_...`, stored hashed). When multiple sessions are active, MCP callers must specify `sessionId` or receive `AMBIGUOUS_SESSION`. A session can only poll its own queue and submit results for commands addressed to its own `sessionId` (`SESSION_ISOLATION_VIOLATION` -> HTTP 403 otherwise).
- **Command Lifecycle**:
  1. MCP tool call creates a command record (`cmd_...`) and pushes it onto the target session queue.
  2. Studio plugin's `GET /api/bridge/poll` loop claims queued commands (short long-poll up to `MAX_POLL_WAIT_MS` to stay well inside Vercel function timeouts).
  3. Studio executes the handler and posts `{ commandId, ok, result, error, durationMs }` to `POST /api/bridge/result`.
  4. MCP request polls the durable store for the result until resolved or `COMMAND_TIMEOUT` expires.

### 4. Roblox Studio Luau Connector (`plugin/RobloxConnector.lua`)
- Uses only verified Roblox Studio APIs (`HttpService:RequestAsync`, `ChangeHistoryService`, `Selection`, `LogService`, `ScriptContext`, `RunService`, `StudioTestService`).
- Captures Output logs (`LogService.MessageOut`) and script errors (`ScriptContext.Error`) into bounded in-memory ring buffers.
- Wraps mutating operations in `ChangeHistoryService` undo waypoints so developers can Ctrl+Z any remote edit.
- Implements exponential backoff on transient network failures and surfaces connection status in a DockWidget UI.
