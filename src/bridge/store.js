/**
 * Pluggable durable storage adapters for the Roblox MCP remote bridge.
 *
 * Supported backends:
 *  1. Upstash Redis REST API (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
 *  2. Supabase PostgREST (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)
 *  3. Ephemeral in-memory store (local dev/tests only; blocked in Vercel production
 *     unless ALLOW_EPHEMERAL_STORE=true is explicitly set).
 */

export class UpstashRedisStore {
  constructor({ url, token, prefix = "roblox_mcp" }) {
    this.backend = "upstash-redis";
    this.durable = true;
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.prefix = prefix;
  }

  k(key) {
    return `${this.prefix}:${key}`;
  }

  async command(args) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(args)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Upstash Redis error (${res.status}): ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    if (data.error) throw new Error(`Upstash Redis command error: ${data.error}`);
    return data.result;
  }

  async getJson(key) {
    const raw = await this.command(["GET", this.k(key)]);
    if (raw == null) return null;
    return JSON.parse(raw);
  }

  async setJson(key, value, ttlMs) {
    const payload = JSON.stringify(value);
    if (ttlMs && ttlMs > 0) {
      await this.command(["SET", this.k(key), payload, "PX", String(Math.ceil(ttlMs))]);
    } else {
      await this.command(["SET", this.k(key), payload]);
    }
  }

  async takeJson(key) {
    const raw = await this.command(["GETDEL", this.k(key)]);
    if (raw == null) return null;
    return JSON.parse(raw);
  }

  async deleteKey(key) {
    await this.command(["DEL", this.k(key)]);
  }

  async listKeysByPrefix(prefix) {
    const pattern = this.k(`${prefix}*`);
    const keys = [];
    let cursor = "0";
    for (let i = 0; i < 20; i++) {
      const [nextCursor, batch] = await this.command(["SCAN", cursor, "MATCH", pattern, "COUNT", "100"]);
      for (const fullKey of batch || []) {
        keys.push(fullKey.slice(this.prefix.length + 1));
      }
      cursor = String(nextCursor);
      if (cursor === "0") break;
    }
    return keys;
  }

  async enqueueCommand(sessionId, commandObj, ttlMs) {
    const queueKey = this.k(`queue:${sessionId}`);
    await this.command(["RPUSH", queueKey, JSON.stringify(commandObj)]);
    if (ttlMs && ttlMs > 0) {
      await this.command(["PEXPIRE", queueKey, String(Math.ceil(ttlMs))]);
    }
  }

  async dequeueCommands(sessionId, maxCount = 10) {
    const queueKey = this.k(`queue:${sessionId}`);
    const out = [];
    for (let i = 0; i < maxCount; i++) {
      const raw = await this.command(["LPOP", queueKey]);
      if (raw == null) break;
      out.push(JSON.parse(raw));
    }
    return out;
  }

  async incrementRateLimit(key, windowMs, maxRequests) {
    const rk = this.k(`ratelimit:${key}`);
    const count = Number(await this.command(["INCR", rk]));
    if (count === 1) {
      await this.command(["PEXPIRE", rk, String(Math.ceil(windowMs))]);
    }
    const pttl = Number(await this.command(["PTTL", rk]));
    const retryAfterSec = pttl > 0 ? Math.ceil(pttl / 1000) : Math.ceil(windowMs / 1000);
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      limit: maxRequests,
      retryAfterSec
    };
  }
}

export class SupabaseStore {
  constructor({ url, serviceRoleKey }) {
    this.backend = "supabase-postgres";
    this.durable = true;
    this.baseUrl = `${url.replace(/\/+$/, "")}/rest/v1`;
    this.serviceRoleKey = serviceRoleKey;
  }

  headers(extra = {}) {
    return {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      "Content-Type": "application/json",
      ...extra
    };
  }

  async request(path, options = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: this.headers(options.headers)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Supabase REST error (${res.status}): ${text.slice(0, 200)}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async getJson(key) {
    const nowIso = new Date().toISOString();
    const rows = await this.request(
      `/roblox_bridge_kv?key=eq.${encodeURIComponent(key)}&expires_at=gt.${encodeURIComponent(nowIso)}&select=value`
    );
    return rows && rows.length > 0 ? rows[0].value : null;
  }

  async setJson(key, value, ttlMs) {
    const expiresAt = new Date(Date.now() + (ttlMs || 30 * 60 * 1000)).toISOString();
    await this.request("/roblox_bridge_kv?on_conflict=key", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        key,
        value,
        expires_at: expiresAt,
        updated_at: new Date().toISOString()
      })
    });
  }

  async takeJson(key) {
    const nowIso = new Date().toISOString();
    const rows = await this.request(
      `/roblox_bridge_kv?key=eq.${encodeURIComponent(key)}&expires_at=gt.${encodeURIComponent(nowIso)}`,
      {
        method: "DELETE",
        headers: { Prefer: "return=representation" }
      }
    );
    return rows && rows.length > 0 ? rows[0].value : null;
  }

  async deleteKey(key) {
    await this.request(`/roblox_bridge_kv?key=eq.${encodeURIComponent(key)}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });
  }

  async listKeysByPrefix(prefix) {
    const nowIso = new Date().toISOString();
    const rows = await this.request(
      `/roblox_bridge_kv?key=like.${encodeURIComponent(`${prefix}*`)}&expires_at=gt.${encodeURIComponent(nowIso)}&select=key`
    );
    return (rows || []).map((r) => r.key);
  }

  async enqueueCommand(sessionId, commandObj, ttlMs) {
    const expiresAt = new Date(Date.now() + (ttlMs || 60 * 1000)).toISOString();
    await this.request("/roblox_bridge_queue", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        session_id: sessionId,
        command_id: commandObj.commandId,
        payload: commandObj,
        status: "pending",
        expires_at: expiresAt
      })
    });
  }

  async dequeueCommands(sessionId, maxCount = 10) {
    const nowIso = new Date().toISOString();
    const pending = await this.request(
      `/roblox_bridge_queue?session_id=eq.${encodeURIComponent(sessionId)}&status=eq.pending&expires_at=gt.${encodeURIComponent(nowIso)}&order=id.asc&limit=${maxCount}&select=id,payload`
    );
    if (!pending || pending.length === 0) return [];
    const claimed = [];
    for (const row of pending) {
      const updated = await this.request(
        `/roblox_bridge_queue?id=eq.${row.id}&status=eq.pending`,
        {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            status: "claimed",
            claimed_at: new Date().toISOString()
          })
        }
      );
      if (updated && updated.length > 0) {
        claimed.push(row.payload);
      }
    }
    return claimed;
  }

  async incrementRateLimit(key, windowMs, maxRequests) {
    const now = Date.now();
    const bucket = Math.floor(now / windowMs);
    const rk = `ratelimit:${key}:${bucket}`;
    const existing = await this.getJson(rk);
    const count = (existing?.count || 0) + 1;
    const remainingMs = (bucket + 1) * windowMs - now;
    await this.setJson(rk, { count }, Math.max(remainingMs, 1000));
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      limit: maxRequests,
      retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000))
    };
  }
}

export class MemoryStore {
  constructor() {
    this.backend = "memory-ephemeral";
    this.durable = false;
    this.kv = new Map();
    this.queues = new Map();
    this.rateLimits = new Map();
  }

  _purgeExpired(key) {
    const entry = this.kv.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.kv.delete(key);
      return null;
    }
    return entry || null;
  }

  async getJson(key) {
    const entry = this._purgeExpired(key);
    return entry ? structuredClone(entry.value) : null;
  }

  async setJson(key, value, ttlMs) {
    const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : Number.MAX_SAFE_INTEGER;
    this.kv.set(key, { value: structuredClone(value), expiresAt });
  }

  async takeJson(key) {
    const entry = this._purgeExpired(key);
    if (!entry) return null;
    this.kv.delete(key);
    return structuredClone(entry.value);
  }

  async deleteKey(key) {
    this.kv.delete(key);
  }

  async listKeysByPrefix(prefix) {
    const now = Date.now();
    const keys = [];
    for (const [k, entry] of this.kv.entries()) {
      if (entry.expiresAt <= now) {
        this.kv.delete(k);
        continue;
      }
      if (k.startsWith(prefix)) keys.push(k);
    }
    return keys;
  }

  async enqueueCommand(sessionId, commandObj, ttlMs) {
    const list = this.queues.get(sessionId) || [];
    list.push({
      payload: structuredClone(commandObj),
      expiresAt: Date.now() + (ttlMs || 60 * 1000)
    });
    this.queues.set(sessionId, list);
  }

  async dequeueCommands(sessionId, maxCount = 10) {
    const now = Date.now();
    const list = (this.queues.get(sessionId) || []).filter((item) => item.expiresAt > now);
    const taken = list.splice(0, maxCount).map((item) => structuredClone(item.payload));
    if (list.length === 0) {
      this.queues.delete(sessionId);
    } else {
      this.queues.set(sessionId, list);
    }
    return taken;
  }

  async incrementRateLimit(key, windowMs, maxRequests) {
    const now = Date.now();
    let entry = this.rateLimits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
    }
    entry.count += 1;
    this.rateLimits.set(key, entry);
    return {
      allowed: entry.count <= maxRequests,
      remaining: Math.max(0, maxRequests - entry.count),
      limit: maxRequests,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  }
}

export function createBridgeStore(config) {
  const mode = config.storeBackend;

  if (mode === "upstash" || (mode === "auto" && config.upstashUrl && config.upstashToken)) {
    if (!config.upstashUrl || !config.upstashToken) {
      throw new Error("BRIDGE_STORE_BACKEND=upstash requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.");
    }
    return new UpstashRedisStore({ url: config.upstashUrl, token: config.upstashToken });
  }

  if (mode === "supabase" || (mode === "auto" && config.supabaseUrl && config.supabaseServiceRoleKey)) {
    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      throw new Error("BRIDGE_STORE_BACKEND=supabase requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
    }
    return new SupabaseStore({
      url: config.supabaseUrl,
      serviceRoleKey: config.supabaseServiceRoleKey
    });
  }

  if (config.isVercel && !config.allowEphemeralStore) {
    throw new Error(
      "Durable bridge storage is required on Vercel. Configure UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (never rely on serverless memory in production)."
    );
  }

  return new MemoryStore();
}
