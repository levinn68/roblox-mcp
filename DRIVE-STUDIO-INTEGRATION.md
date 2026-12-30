# DRIVE STUDIO Integration Guide

This guide explains how to connect your deployed **Roblox MCP** HTTPS server to **DRIVE STUDIO** so all 14 Roblox Studio tools appear in **DRIVE TOOLS**.

## Prerequisites

1. `levinn68/roblox-mcp` is deployed to Vercel with a live HTTPS URL (for example, `https://roblox-mcp.vercel.app`).
2. `GET https://<your-deployment>.vercel.app/health` returns `200 OK` with `"durable": true`.
3. You have your configured `MCP_AUTH_TOKEN`.

## Step 1: Register the Remote MCP Server in DRIVE

In DRIVE STUDIO (or via DRIVE MCP `drive-mcp-connect`):

- **Server Name**: `Roblox MCP`
- **Transport**: Streamable HTTP (Remote HTTPS MCP)
- **Endpoint URL**: `https://<your-deployment>.vercel.app/mcp`
- **Authentication**: Bearer Token
  - Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

## Step 2: Verify Tool Discovery in DRIVE TOOLS

Once connected and enabled in DRIVE:

1. Inspect the connected server's tools in DRIVE (`drive-mcp-tools` for `Roblox MCP`).
2. Confirm all **14 tools** are discovered:
   - `roblox_status`
   - `execute_luau`
   - `inspect_instance`
   - `search_game_tree`
   - `script_read`
   - `script_edit`
   - `start_stop_play`
   - `get_selected_instance`
   - `get_game_services`
   - `create_instance`
   - `delete_instance`
   - `set_instance_property`
   - `get_script_errors`
   - `get_output_logs`

## Step 3: Pair Roblox Studio & Run End-to-End Check

1. Mint a one-time pairing token:
   ```bash
   curl -X POST https://<your-deployment>.vercel.app/api/bridge/pairing-token \
     -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"label":"DRIVE Studio Session"}'
   ```
2. Open the **Roblox MCP** plugin in Roblox Studio, paste your Vercel HTTPS URL and pairing token, and click **Pair & Connect**.
3. Call `roblox_status` from DRIVE TOOLS and confirm `onlineSessionCount >= 1`.
4. Call `get_game_services` or `inspect_instance` (e.g. `path: "Workspace"`) to verify live command execution and result delivery.

## Troubleshooting

- **401 Unauthorized**: Verify `Authorization: Bearer <MCP_AUTH_TOKEN>` matches Vercel's `MCP_AUTH_TOKEN` exactly.
- **NO_ACTIVE_SESSION**: Studio is not paired or the session TTL expired; mint a new pairing token and reconnect in the Studio plugin.
- **AMBIGUOUS_SESSION**: Multiple Studio windows are paired; call `roblox_status` to list session IDs and pass `sessionId` in subsequent tool calls.
- **COMMAND_TIMEOUT**: Verify **Allow HTTP Requests** is enabled in Roblox Studio Game Settings and the plugin status shows **Connected**.
