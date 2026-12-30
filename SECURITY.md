# Security Model

## Core Security Controls

1. **No Secrets in Public Plugin Source**
   - `plugin/RobloxConnector.lua` contains zero hardcoded tokens or credentials.
   - Developers pair each Studio instance using a short-lived, single-use pairing token (`rblx_pair_...`) minted on demand by the server.

2. **Hashed Credentials & Constant-Time Verification**
   - Pairing tokens and per-session Studio tokens (`rblx_sess_...`) are stored only as SHA-256 hashes in the bridge store.
   - `src/security/auth.js` compares secrets using `crypto.timingSafeEqual` to prevent timing side-channel attacks.

3. **Strict Session Isolation**
   - Each Studio session has its own `sessionId` and unique `sessionToken`.
   - A Studio session can only poll its own queue and post results for commands belonging to its own `sessionId`. Cross-session result submission is rejected with HTTP `403` (`SESSION_ISOLATION_VIOLATION`).
   - When multiple Studio sessions are connected, MCP tool calls without an explicit `sessionId` fail closed with `AMBIGUOUS_SESSION`.

4. **Destructive Action Guards (Defense in Depth)**
   - **Server-side**: `execute_luau`, `script_edit`, and `delete_instance` reject execution unless `confirm: true` is explicitly passed (`CONFIRMATION_REQUIRED`).
   - **Studio-side**: `execute_luau` is additionally gated by a local **"Allow Remote Luau Execution"** checkbox in the Roblox Studio DockWidget UI that defaults to **OFF**.
   - **Undo Safety**: Script edits, instance creations, property changes, and deletions are wrapped in `ChangeHistoryService` undo waypoints.

5. **Rate Limiting & Session Expiration**
   - Sliding-window rate limiting (`RATE_LIMIT_MAX_REQUESTS` per `RATE_LIMIT_WINDOW_MS`) protects MCP and bridge endpoints, returning HTTP `429` with `Retry-After`.
   - Pairing tokens expire automatically (`PAIRING_TOKEN_TTL_MS`, default 10 minutes) and are invalidated immediately after first use.
   - Inactive Studio sessions expire automatically (`SESSION_TTL_MS`, default 30 minutes) unless refreshed by heartbeats.

6. **Production Storage Guard**
   - On Vercel (`VERCEL=1`), the server refuses to fall back to ephemeral in-memory storage unless `ALLOW_EPHEMERAL_STORE=true` is explicitly set (never recommended for production).

## Operational Recommendations

- Use a random 32+ byte `MCP_AUTH_TOKEN` and rotate it periodically in Vercel and DRIVE STUDIO.
- Restrict `ALLOWED_ORIGINS` to your trusted client origins if browser-based MCP clients are used.
- Keep **Allow Remote Luau Execution** disabled in Roblox Studio unless you actively need `execute_luau`.
