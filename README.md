# Roblox MCP

Production-oriented remote **Model Context Protocol (MCP)** server and **Roblox Studio Luau Connector** designed for HTTPS deployment on Vercel with durable remote session storage and direct integration with **DRIVE STUDIO**.

## What It Does

Roblox Studio runs locally on a developer workstation, while AI clients (including DRIVE STUDIO) connect to remote HTTPS MCP endpoints. **Roblox MCP** bridges the two securely:

1. **MCP Core (`POST /mcp`)**: Stateless Streamable HTTP MCP server built with `@modelcontextprotocol/sdk` and Zod validation, exposing 14 structured Roblox Studio tools.
2. **Durable Remote Bridge (`/api/bridge/*`)**: Persists pairing tokens, isolated Studio sessions, command queues, and results in **Upstash Redis** or **Supabase Postgres** (never serverless in-memory state in production).
3. **Roblox Studio Connector (`plugin/RobloxConnector.lua`)**: Luau Studio plugin using verified `HttpService:RequestAsync` polling with exponential backoff, heartbeat monitoring, `ChangeHistoryService` undo waypoints, and a local safety toggle for `execute_luau`.

## Available MCP Tools (14)

| Tool | Category | Destructive / Guarded |
| :--- | :--- | :--- |
| `roblox_status` | Bridge & Session Health | No |
| `get_game_services` | Explorer Inspection | No |
| `inspect_instance` | Explorer Inspection | No |
| `search_game_tree` | Explorer Inspection | No |
| `get_selected_instance` | Explorer Inspection | No |
| `script_read` | Script Inspection | No |
| `script_edit` | Script Modification | Yes (`confirm: true`) |
| `create_instance` | Scene Editing | No |
| `delete_instance` | Scene Editing | Yes (`confirm: true`) |
| `set_instance_property` | Scene Editing | No |
| `start_stop_play` | Playtest Control | No |
| `get_script_errors` | Diagnostics | No |
| `get_output_logs` | Diagnostics | No |
| `execute_luau` | Arbitrary Luau Execution | Yes (`confirm: true` + Studio plugin opt-in) |

## Quick Start

```bash
git clone https://github.com/levinn68/roblox-mcp.git
cd roblox-mcp
npm install
cp .env.example .env
# Set MCP_AUTH_TOKEN (minimum 32 random characters)
npm run check
npm test
npm start
```

## Documentation

- [Installation & Vercel Deployment](INSTALLATION.md)
- [System Architecture](ARCHITECTURE.md)
- [MCP & Bridge API Reference](API.md)
- [Security Model](SECURITY.md)
- [DRIVE STUDIO Integration Guide](DRIVE-STUDIO-INTEGRATION.md)
- [Changelog](CHANGELOG.md)
- [Project Progress & Next Steps](CONTINUE-FROM-HERE.md)
