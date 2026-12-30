# Installation & Deployment Guide

## Prerequisites

- **Node.js** 18+ (tested on Node 18.20.4)
- **Roblox Studio** with **Game Settings → Security → Allow HTTP Requests** enabled for the place you are editing
- A durable storage backend for Vercel deployment:
  - **Option A (Recommended)**: [Upstash Redis](https://upstash.com/) (REST API URL + Token)
  - **Option B**: [Supabase](https://supabase.com/) (Project URL + Service Role Key + SQL migration)

## 1. Local Development Setup

```bash
git clone https://github.com/levinn68/roblox-mcp.git
cd roblox-mcp
npm install
cp .env.example .env
```

Generate a strong `MCP_AUTH_TOKEN`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Put that value in `.env` as `MCP_AUTH_TOKEN`. Locally (when `VERCEL` is not set), the server defaults to an in-memory store if neither Upstash nor Supabase credentials are configured.

Run syntax checks, automated tests, and the local server:

```bash
npm run check
npm test
npm start
```

Verify health:

```bash
curl http://localhost:3000/health
```

## 2. Durable Storage Configuration (Required for Vercel)

Serverless functions on Vercel do not share in-memory state across invocations. `src/bridge/store.js` intentionally throws an error on `VERCEL=1` unless a durable backend is configured.

### Option A: Upstash Redis (Fastest)

1. Create a Redis database in Upstash.
2. Copy the **REST URL** and **REST Token**.
3. Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in Vercel Environment Variables.

### Option B: Supabase Postgres

1. Open your Supabase project's **SQL Editor**.
2. Execute the migration file `supabase/migrations/001_roblox_mcp_bridge.sql`.
3. Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in Vercel Environment Variables.

## 3. Deploy to Vercel (HTTPS)

1. Go to [Vercel Dashboard](https://vercel.com/new) and import `levinn68/roblox-mcp`.
2. Keep the default project root; `vercel.json` automatically routes:
   - `/mcp` → `api/mcp.js`
   - `/health` → `api/health.js`
   - `/api/bridge/:action` → `api/bridge/[action].js`
3. Configure Environment Variables in Vercel Project Settings:
   - `MCP_AUTH_TOKEN` (required)
   - `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` **or** `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`
4. Deploy from `main`. Automatic deployments trigger on every push to `main`.

### Verify Live Deployment

```bash
# 1. Health check
curl https://<your-deployment>.vercel.app/health

# 2. MCP initialize
curl -X POST https://<your-deployment>.vercel.app/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify","version":"1.0.0"}}}'

# 3. MCP tool discovery (14 tools)
curl -X POST https://<your-deployment>.vercel.app/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

## 4. Install the Roblox Studio Connector Plugin

1. Open Roblox Studio and open a place.
2. Enable **Game Settings → Security → Allow HTTP Requests**.
3. Save `plugin/RobloxConnector.lua` into your local Roblox Studio Plugins folder:
   - **Windows**: `%LOCALAPPDATA%\Roblox\Plugins\RobloxConnector.lua`
   - **macOS**: `~/Documents/Roblox/Plugins/RobloxConnector.lua`
4. Restart Roblox Studio (or click **Plugins → Manage Plugins**).
5. Open the **Roblox MCP** panel from the Plugins toolbar.
6. Mint a one-time pairing token from your deployed server:
   ```bash
   curl -X POST https://<your-deployment>.vercel.app/api/bridge/pairing-token \
     -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"label":"My Studio Session"}'
   ```
7. Paste your Vercel HTTPS base URL and the `rblx_pair_...` token into the plugin UI and click **Pair & Connect**.
