# API Reference

All endpoints accept and return JSON. Authenticated endpoints require `Authorization: Bearer <token>`.

## Health Endpoint

### `GET /health`
Public liveness and bridge summary endpoint.

**Response (`200 OK`)**
```json
{
  "ok": true,
  "service": "roblox-studio-mcp",
  "version": "1.1.0",
  "storeBackend": "upstash-redis",
  "durable": true,
  "activeSessions": 1,
  "onlineSessions": 1,
  "timestamp": "2026-12-30T21:00:00.000Z"
}
```

---

## MCP Endpoint

### `POST /mcp`
Stateless Streamable HTTP MCP JSON-RPC 2.0 endpoint.
- **Auth**: `Authorization: Bearer <MCP_AUTH_TOKEN>`
- **Headers**: `Content-Type: application/json`, `Accept: application/json, text/event-stream`
- **Methods**: `initialize`, `tools/list`, `tools/call`
- Non-POST requests return `405 Method Not Allowed`.

### Registered MCP Tools

| Tool Name | Required Parameters | Optional Parameters | Notes |
| :--- | :--- | :--- | :--- |
| `roblox_status` | *(none)* | `sessionId` | Returns server health, backend type, and paired Studio sessions. |
| `execute_luau` | `code`, `confirm: true` | `sessionId`, `timeoutMs` | Requires both `confirm: true` and the Studio plugin's local execution toggle. |
| `inspect_instance` | `path` | `includeChildren`, `maxChildren`, `sessionId`, `timeoutMs` | Inspects properties, attributes, and children. |
| `search_game_tree` | `query` | `scope`, `className`, `maxResults`, `sessionId`, `timeoutMs` | Case-insensitive search across DataModel services. |
| `script_read` | `path` | `startLine`, `endLine`, `sessionId`, `timeoutMs` | Reads `Script`, `LocalScript`, or `ModuleScript` source. |
| `script_edit` | `path`, `confirm: true`, (`source` or `targetText`+`replacementText`) | `mode` (`replace`\|`patch`), `sessionId`, `timeoutMs` | Recorded as a Studio undo waypoint. |
| `start_stop_play` | `action` (`start`\|`run`\|`stop`\|`status`) | `sessionId`, `timeoutMs` | Controls Studio playtest state. |
| `get_selected_instance` | *(none)* | `includeProperties`, `sessionId`, `timeoutMs` | Reads current Explorer `Selection`. |
| `get_game_services` | *(none)* | `sessionId`, `timeoutMs` | Lists standard Roblox services and child counts. |
| `create_instance` | `className`, `parentPath` | `name`, `properties`, `sessionId`, `timeoutMs` | Creates an Instance with typed Roblox property values. |
| `delete_instance` | `path`, `confirm: true` | `sessionId`, `timeoutMs` | Destroys the target Instance (with undo waypoint). |
| `set_instance_property` | `path`, `property`, `value` | `sessionId`, `timeoutMs` | Supports primitives and typed objects (`Vector3`, `CFrame`, `Color3`, `UDim2`, `BrickColor`, `Enum`, `NumberRange`). |
| `get_script_errors` | *(none)* | `limit`, `clear`, `sessionId`, `timeoutMs` | Returns captured `ScriptContext.Error` entries. |
| `get_output_logs` | *(none)* | `level`, `limit`, `clear`, `sessionId`, `timeoutMs` | Returns captured `LogService.MessageOut` entries. |
| `render_map_view` | *(none)* | `view`, `rootPath`, `cameraPosition`, `lookAt`, `fov`, `width`, `height`, `maxParts`, `includeAudit`, `syncStudioCamera`, `sessionId`, `timeoutMs` | Renders a 3D PNG image (`type: "image"`) of the map (`overview` 4-angle grid, `top`, `isometric`, `front`, `side`, `camera`, or `custom` walkthrough) + spatial QA summary. |
| `audit_map` | *(none)* | `rootPath`, `maxParts`, `floatingThreshold`, `strayDistance`, `sessionId`, `timeoutMs` | Runs automated physical/spatial QA (unanchored parts, floating parts, severe overlap/Z-fighting, spawn clearance, stray parts) with a `healthScore` (0-100). |
| `set_camera` | `focusPath` or (`position` + `lookAt`) | `distance`, `fov`, `sessionId`, `timeoutMs` | Moves Roblox Studio's `CurrentCamera` to inspect a specific spot or frame a Model/Part. |

---

## Remote Bridge Endpoints

### `POST /api/bridge/pairing-token`
Mints a single-use pairing token for Roblox Studio.
- **Auth**: `Authorization: Bearer <MCP_AUTH_TOKEN>`
- **Body**: `{ "label": "Optional session label" }`
- **Response (`201 Created`)**: `{ "ok": true, "pairingToken": "rblx_pair_...", "expiresAt": "..." }`

### `POST /api/bridge/pair`
Exchanges a single-use pairing token for a Studio session credential.
- **Auth**: `Authorization: Bearer <pairingToken>`
- **Body**: `{ "studioName": "Roblox Studio", "placeId": 12345, "placeName": "MyPlace", "studioVersion": "...", "pluginVersion": "1.1.0" }`
- **Response (`200 OK`)**: `{ "ok": true, "sessionId": "sess_...", "sessionToken": "rblx_sess_...", "expiresAt": "..." }`

### `GET /api/bridge/poll?sessionId=<id>&waitMs=<ms>`
Claims pending commands for the authenticated Studio session.
- **Auth**: `Authorization: Bearer <sessionToken>` (and `sessionId` query param or `X-Roblox-Session-Id` header)
- **Response (`200 OK`)**: `{ "ok": true, "sessionId": "sess_...", "commands": [...] }`

### `POST /api/bridge/result`
Delivers execution output for a claimed command.
- **Auth**: `Authorization: Bearer <sessionToken>` + `X-Roblox-Session-Id: <sessionId>`
- **Body**: `{ "commandId": "cmd_...", "ok": true, "result": {}, "error": null, "durationMs": 12 }`

### `POST /api/bridge/heartbeat`
Refreshes session TTL and updates Studio playtest metadata.
- **Auth**: `Authorization: Bearer <sessionToken>` + `X-Roblox-Session-Id: <sessionId>`
- **Body**: `{ "isPlaying": false, "placeName": "MyPlace", "placeId": 12345 }`

### `GET /api/bridge/sessions`
Lists active Studio sessions.
- **Auth**: `Authorization: Bearer <MCP_AUTH_TOKEN>`

### `POST /api/bridge/disconnect`
Terminates a Studio session immediately.
- **Auth**: `Authorization: Bearer <sessionToken>` + `X-Roblox-Session-Id: <sessionId>` (or admin `MCP_AUTH_TOKEN` with `{ "sessionId": "sess_..." }`)
