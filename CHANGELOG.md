# Changelog

All notable changes to **Roblox MCP** (`levinn68/roblox-mcp`) are documented in this file.

## [1.0.0] - 2026-12-30

### Added
- **Phase 1 — MCP Core**: Production Node.js MCP server using `@modelcontextprotocol/sdk` Streamable HTTP transport (`POST /mcp`), Zod input validation, Bearer token auth, rate limiting, structured JSON responses, and all 14 required Roblox Studio tools (`roblox_status`, `execute_luau`, `inspect_instance`, `search_game_tree`, `script_read`, `script_edit`, `start_stop_play`, `get_selected_instance`, `get_game_services`, `create_instance`, `delete_instance`, `set_instance_property`, `get_script_errors`, `get_output_logs`).
- **Phase 2 — Roblox Studio Connector**: Full Luau plugin (`plugin/RobloxConnector.lua`) with DockWidget UI, `HttpService:RequestAsync` polling and exponential backoff, one-time pairing token exchange, heartbeat monitoring, `LogService` and `ScriptContext` ring buffers, `ChangeHistoryService` undo waypoints, typed Roblox datatype serializer/deserializer, and local OFF-by-default `execute_luau` safety toggle.
- **Phase 3 — Durable Remote Bridge**: Pluggable persistent bridge store supporting Upstash Redis REST and Supabase PostgREST (`supabase/migrations/001_roblox_mcp_bridge.sql`), SHA-256 hashed one-time pairing tokens, per-session isolated Bearer tokens, command queuing, result delivery, TTL expiration, and Vercel ephemeral-store guard.
- **Phase 6 — Automated Test Suite**: Integration tests (`test/roblox-mcp.test.js`) verifying health, Vercel durable-store guard, MCP auth, invalid JSON handling, `initialize`, 14-tool discovery, destructive confirmation guards, one-time pairing, heartbeat, multi-session isolation, script read/edit, playtest control, command timeout, session expiration/reconnection, and rate limiting.
- **Phase 7 — Documentation**: Complete `README.md`, `INSTALLATION.md`, `ARCHITECTURE.md`, `API.md`, `SECURITY.md`, `DRIVE-STUDIO-INTEGRATION.md`, `CHANGELOG.md`, `CONTINUE-FROM-HERE.md`, and `.env.example`.

### Fixed
- Resolved previous missing-SHA GitHub file upload failures by using atomic multi-file commits.
- Added Node 18 `globalThis.crypto` polyfill (`node:crypto` `webcrypto`) in `src/mcp-server.js` for compatibility with Node 18 runtimes.
