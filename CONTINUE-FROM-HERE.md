# Continue From Here — Roblox MCP

Last updated: Stage 3 (Phase 6 Automated Testing Complete)
Repository: `https://github.com/levinn68/roblox-mcp` (branch: `main`)

## Completed Stages

- **Stage 0 — Repository Audit & Upload Fix** (`361c538` -> atomic GitHub commits): Inspected all 9 starter files in `levinn68/roblox-mcp` and switched to atomic multi-file commits to avoid missing-SHA conflicts.
- **Stage 1 — Phase 1 (MCP Core) & Phase 3 (Remote Bridge)**:
  - Commits: `06f35ba`, `a1853a2`, `a5d244c`
  - Official `@modelcontextprotocol/sdk` Streamable HTTP transport (`POST /mcp`), Zod validation, Bearer auth, rate limiting, structured JSON responses, explicit `confirm=true` guard on destructive tools (`execute_luau`, `script_edit`, `delete_instance`).
  - All 14 required MCP tools implemented: `roblox_status`, `execute_luau`, `inspect_instance`, `search_game_tree`, `script_read`, `script_edit`, `start_stop_play`, `get_selected_instance`, `get_game_services`, `create_instance`, `delete_instance`, `set_instance_property`, `get_script_errors`, `get_output_logs`.
  - Durable bridge storage backends: Upstash Redis REST (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`) and Supabase PostgREST (`SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`, schema in `supabase/migrations/001_roblox_mcp_bridge.sql`), plus local-only `MemoryStore` guarded to throw on `VERCEL=1`.
- **Stage 2 — Phase 2 (Roblox Studio Connector Plugin)**:
  - Commit: `867a8cc`
  - `plugin/RobloxConnector.lua`: DockWidget UI, `HttpService:RequestAsync` polling with exponential backoff, one-time pairing token exchange, session heartbeat, `LogService.MessageOut` and `ScriptContext.Error` ring buffers, `ChangeHistoryService` undo waypoints, local "Allow Remote Luau Execution" safety toggle (OFF by default), and all 13 Studio-side handlers.
- **Stage 3 — Phase 6 (Automated Testing & Node 18 Compatibility Fix)**:
  - Added Node 18 `globalThis.crypto` polyfill (`node:crypto` `webcrypto`) in `src/mcp-server.js` for full compatibility with Node 18+ serverless and test runtimes.
  - Added `test/roblox-mcp.test.js` covering: health endpoint, Vercel durable-store guard, MCP auth (401 missing/bad token), invalid JSON (-32700), GET /mcp (405), MCP `initialize`, `tools/list` (all 14 tools), `confirm=true` enforcement, one-time pairing token enforcement, heartbeat, multi-session isolation, script read/edit, playtest control, command timeout, session expiration & reconnection, and rate limiting.
  - Verified locally: `npm run check` (11/11 files, exit 0) and `npm test` (4/4 test suites passed, 0 failed, 3.6s).

## Next Stages

- **Stage 4 — Phase 7 (Documentation)**: Write and push `README.md`, `INSTALLATION.md`, `ARCHITECTURE.md`, `API.md`, `SECURITY.md`, `DRIVE-STUDIO-INTEGRATION.md`, `CHANGELOG.md`, `CONTINUE-FROM-HERE.md`, and `.env.example`.
- **Stage 5 — Phase 4 (Vercel Deployment) & Phase 5 (DRIVE Studio Integration)**:
  - **Blocker**: Vercel Official MCP in DRIVE is currently unauthorized (`authorized: false`).
  - Once Vercel is authorized (or deployed via Vercel Dashboard from `levinn68/roblox-mcp` `main`) and environment variables (`MCP_AUTH_TOKEN` + Upstash Redis or Supabase credentials) are configured:
    1. Verify live `GET https://<deployment>/health` and `POST https://<deployment>/mcp` (`initialize` + `tools/list`).
    2. Register the live HTTPS `/mcp` endpoint in DRIVE STUDIO with Bearer auth and confirm all 14 Roblox tools appear in DRIVE TOOLS.
