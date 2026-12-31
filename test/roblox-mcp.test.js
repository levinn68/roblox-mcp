import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createAppServer } from "../server.js";
import { createBridgeStore, MemoryStore } from "../src/bridge/store.js";
import { getConfig } from "../src/config.js";

const TEST_AUTH_TOKEN = "test-mcp-secret-token-at-least-32-chars-long";

const REQUIRED_TOOLS = [
  "roblox_status",
  "execute_luau",
  "inspect_instance",
  "search_game_tree",
  "script_read",
  "script_edit",
  "start_stop_play",
  "get_selected_instance",
  "get_game_services",
  "create_instance",
  "delete_instance",
  "set_instance_property",
  "get_script_errors",
  "get_output_logs",
  "render_map_view",
  "audit_map",
  "set_camera"
];

async function startTestServer(extraEnv = {}) {
  const env = {
    MCP_AUTH_TOKEN: TEST_AUTH_TOKEN,
    LOG_LEVEL: "silent",
    COMMAND_TIMEOUT_MS: "2000",
    MAX_POLL_WAIT_MS: "500",
    RATE_LIMIT_MAX_REQUESTS: "200",
    ...extraEnv
  };
  const { server, runtime } = createAppServer({ env, store: new MemoryStore() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    runtime,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); })
  };
}

async function mcpRpc(baseUrl, body, token = TEST_AUTH_TOKEN) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream"
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

async function pairSimulatedStudio(baseUrl, placeName = "TestPlace", placeId = 12345) {
  const ptRes = await fetch(`${baseUrl}/api/bridge/pairing-token`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_AUTH_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ label: placeName })
  });
  assert.equal(ptRes.status, 201);
  const ptData = await ptRes.json();
  assert.ok(ptData.pairingToken.startsWith("rblx_pair_"));

  const pairRes = await fetch(`${baseUrl}/api/bridge/pair`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ptData.pairingToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      studioName: "Roblox Studio",
      placeId,
      placeName,
      studioVersion: "0.650.0",
      pluginVersion: "1.1.0"
    })
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();
  assert.ok(pairData.sessionId.startsWith("sess_"));
  assert.ok(pairData.sessionToken.startsWith("rblx_sess_"));
  return { pairingToken: ptData.pairingToken, ...pairData };
}

test("1. Health endpoint and durable store guard on Vercel", async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.service, "roblox-studio-mcp");
    assert.equal(data.activeSessions, 0);
  } finally {
    await app.close();
  }

  assert.throws(
    () => createBridgeStore(getConfig({ VERCEL: "1", MCP_AUTH_TOKEN: TEST_AUTH_TOKEN })),
    /Durable bridge storage is required on Vercel/
  );
});

test("2. MCP authentication, invalid requests, initialize, and 17-tool discovery", async () => {
  const app = await startTestServer();
  try {
    const noAuth = await mcpRpc(app.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "");
    assert.equal(noAuth.status, 401);

    const badAuth = await mcpRpc(app.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "wrong-token");
    assert.equal(badAuth.status, 401);

    const badJson = await mcpRpc(app.baseUrl, "{not-valid-json");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, -32700);

    const getRes = await fetch(`${app.baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` }
    });
    assert.equal(getRes.status, 405);

    const init = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.1.0" }
      }
    });
    assert.equal(init.status, 200, JSON.stringify(init));
    assert.equal(init.json.result.serverInfo.name, "roblox-studio-mcp");

    const list = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {}
    });
    assert.equal(list.status, 200);
    const discovered = list.json.result.tools.map((t) => t.name);
    for (const toolName of REQUIRED_TOOLS) {
      assert.ok(discovered.includes(toolName), `Missing required tool: ${toolName}`);
    }
    assert.equal(discovered.length, REQUIRED_TOOLS.length);

    for (const [name, args] of [
      ["execute_luau", { code: "return 1", confirm: false }],
      ["script_edit", { path: "ServerScriptService.Main", source: "print(1)", confirm: false }],
      ["delete_instance", { path: "Workspace.Part", confirm: false }]
    ]) {
      const res = await mcpRpc(app.baseUrl, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name, arguments: args }
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.result.isError, true);
      const payload = JSON.parse(res.json.result.content[0].text);
      assert.equal(payload.error.code, "CONFIRMATION_REQUIRED");
    }
  } finally {
    await app.close();
  }
});

test("3. Pairing token one-time enforcement, heartbeat, and session isolation", async () => {
  const app = await startTestServer();
  try {
    const studioA = await pairSimulatedStudio(app.baseUrl, "PlaceA", 1001);
    const studioB = await pairSimulatedStudio(app.baseUrl, "PlaceB", 1002);

    const reuseRes = await fetch(`${app.baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studioA.pairingToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ studioName: "EvilStudio" })
    });
    assert.equal(reuseRes.status, 401);

    const hbRes = await fetch(`${app.baseUrl}/api/bridge/heartbeat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studioA.sessionToken}`,
        "X-Roblox-Session-Id": studioA.sessionId,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ isPlaying: true })
    });
    assert.equal(hbRes.status, 200);
    const hbData = await hbRes.json();
    assert.equal(hbData.session.isPlaying, true);

    const ambiguous = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "get_game_services", arguments: {} }
    });
    assert.equal(ambiguous.json.result.isError, true);
    assert.equal(JSON.parse(ambiguous.json.result.content[0].text).error.code, "AMBIGUOUS_SESSION");

    const callPromise = mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "inspect_instance",
        arguments: { path: "Workspace.SpawnLocation", sessionId: studioA.sessionId, timeoutMs: 2000 }
      }
    });

    const pollB = await fetch(`${app.baseUrl}/api/bridge/poll?sessionId=${studioB.sessionId}`, {
      headers: { Authorization: `Bearer ${studioB.sessionToken}` }
    }).then((r) => r.json());
    assert.equal(pollB.commands.length, 0);

    const pollA = await fetch(`${app.baseUrl}/api/bridge/poll?sessionId=${studioA.sessionId}&waitMs=500`, {
      headers: { Authorization: `Bearer ${studioA.sessionToken}` }
    }).then((r) => r.json());
    assert.equal(pollA.commands.length, 1);
    const cmd = pollA.commands[0];
    assert.equal(cmd.tool, "inspect_instance");

    const spoofRes = await fetch(`${app.baseUrl}/api/bridge/result`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studioB.sessionToken}`,
        "X-Roblox-Session-Id": studioB.sessionId,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ commandId: cmd.commandId, ok: true, result: { spoofed: true } })
    });
    assert.equal(spoofRes.status, 403);
    const spoofData = await spoofRes.json();
    assert.equal(spoofData.error.code, "SESSION_ISOLATION_VIOLATION");

    const okRes = await fetch(`${app.baseUrl}/api/bridge/result`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studioA.sessionToken}`,
        "X-Roblox-Session-Id": studioA.sessionId,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        commandId: cmd.commandId,
        ok: true,
        result: { name: "SpawnLocation", className: "SpawnLocation" },
        durationMs: 4
      })
    });
    assert.equal(okRes.status, 200);

    const mcpOutcome = await callPromise;
    assert.equal(mcpOutcome.status, 200);
    assert.notEqual(mcpOutcome.json.result.isError, true);
    const parsed = JSON.parse(mcpOutcome.json.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.name, "SpawnLocation");
  } finally {
    await app.close();
  }
});

test("4. Script read/edit, playtest, command timeout, expiration & reconnection, and rate limiting", async () => {
  const app = await startTestServer({ SESSION_TTL_MS: "1500", RATE_LIMIT_MAX_REQUESTS: "200" });
  try {
    const studio = await pairSimulatedStudio(app.baseUrl, "GameDevPlace", 777);

    let scriptSource = "print('hello v1')";
    let isPlaying = false;
    let running = true;

    const poller = (async () => {
      while (running) {
        const res = await fetch(`${app.baseUrl}/api/bridge/poll?sessionId=${studio.sessionId}&waitMs=200`, {
          headers: { Authorization: `Bearer ${studio.sessionToken}` }
        });
        if (!res.ok) break;
        const data = await res.json();
        for (const cmd of data.commands || []) {
          let result = null;
          if (cmd.tool === "script_read") {
            result = { path: cmd.args.path, source: scriptSource };
          } else if (cmd.tool === "script_edit") {
            scriptSource = cmd.args.mode === "patch"
              ? scriptSource.replace(cmd.args.targetText, cmd.args.replacementText)
              : cmd.args.source;
            result = { path: cmd.args.path, newLength: scriptSource.length };
          } else if (cmd.tool === "start_stop_play") {
            if (cmd.args.action === "start") isPlaying = true;
            if (cmd.args.action === "stop") isPlaying = false;
            result = { action: cmd.args.action, isRunning: isPlaying };
          }
          await fetch(`${app.baseUrl}/api/bridge/result`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${studio.sessionToken}`,
              "X-Roblox-Session-Id": studio.sessionId,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ commandId: cmd.commandId, ok: true, result, durationMs: 2 })
          });
        }
      }
    })();

    const readRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "script_read", arguments: { path: "ServerScriptService.Main" } }
    });
    assert.equal(JSON.parse(readRes.json.result.content[0].text).result.source, "print('hello v1')");

    const editRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "script_edit",
        arguments: {
          path: "ServerScriptService.Main",
          mode: "patch",
          targetText: "hello v1",
          replacementText: "hello v2",
          confirm: true
        }
      }
    });
    assert.equal(JSON.parse(editRes.json.result.content[0].text).ok, true);
    assert.equal(scriptSource, "print('hello v2')");

    const startPlay = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "start_stop_play", arguments: { action: "start" } }
    });
    assert.equal(JSON.parse(startPlay.json.result.content[0].text).result.isRunning, true);

    const stopPlay = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "start_stop_play", arguments: { action: "stop" } }
    });
    assert.equal(JSON.parse(stopPlay.json.result.content[0].text).result.isRunning, false);

    running = false;
    await poller;

    const timeoutRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "get_output_logs", arguments: { timeoutMs: 250 } }
    });
    assert.equal(timeoutRes.json.result.isError, true);
    assert.equal(JSON.parse(timeoutRes.json.result.content[0].text).error.code, "COMMAND_TIMEOUT");

    await new Promise((r) => setTimeout(r, 1600));
    const expiredPoll = await fetch(`${app.baseUrl}/api/bridge/poll?sessionId=${studio.sessionId}`, {
      headers: { Authorization: `Bearer ${studio.sessionToken}` }
    });
    assert.equal(expiredPoll.status, 401);

    const reconnected = await pairSimulatedStudio(app.baseUrl, "GameDevPlace-Reconnected", 777);
    assert.ok(reconnected.sessionId !== studio.sessionId);
  } finally {
    await app.close();
  }

  const rlApp = await startTestServer({ RATE_LIMIT_MAX_REQUESTS: "2", RATE_LIMIT_WINDOW_MS: "10000" });
  try {
    const r1 = await mcpRpc(rlApp.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const r2 = await mcpRpc(rlApp.baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const r3 = await mcpRpc(rlApp.baseUrl, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get("retry-after"));
  } finally {
    await rlApp.close();
  }
});

test("5. STDIO entrypoint (drive-mcp-studio compatibility): initialize, 17-tool discovery, and roblox_status", async () => {
  const child = spawn(process.execPath, ["stdio.js"], {
    cwd: process.cwd(),
    env: { ...process.env, LOG_LEVEL: "info" },
    stdio: ["pipe", "pipe", "pipe"]
  });

  const responses = new Map();
  let stdoutBuffer = "";
  let parseErrors = [];

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch (err) {
        parseErrors.push(trimmed);
      }
    }
  });

  const sendAndWait = (payload, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      child.stdin.write(JSON.stringify(payload) + "\n");
      const timer = setInterval(() => {
        if (responses.has(payload.id)) {
          clearInterval(timer);
          resolve(responses.get(payload.id));
        } else if (Date.now() - start > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`STDIO timeout waiting for id=${payload.id}`));
        }
      }, 25);
    });

  try {
    const init = await sendAndWait({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "drive-mcp-studio-test", version: "1.5.0" }
      }
    });
    assert.equal(init.result.serverInfo.name, "roblox-studio-mcp");

    const list = await sendAndWait({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {}
    });
    const names = list.result.tools.map((t) => t.name);
    for (const toolName of REQUIRED_TOOLS) {
      assert.ok(names.includes(toolName), `STDIO missing tool: ${toolName}`);
    }
    assert.equal(names.length, REQUIRED_TOOLS.length);

    const status = await sendAndWait({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "roblox_status", arguments: {} }
    });
    const parsed = JSON.parse(status.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.service, "roblox-studio-mcp");
    assert.equal(parseErrors.length, 0, `Non-JSON leaked to stdout: ${parseErrors.join("; ")}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

test("6. Visual map self-inspection (render_map_view PNG, audit_map QA, and set_camera)", async () => {
  const app = await startTestServer();
  try {
    const studio = await pairSimulatedStudio(app.baseUrl, "MapCheckPlace", 888);
    let running = true;

    const fakeSnapshot = {
      rootPath: "Workspace",
      totalBaseParts: 4,
      capturedParts: 4,
      truncated: false,
      camera: { pos: [30, 15, 30], lookVector: [-0.6, -0.3, -0.6], fov: 65 },
      parts: [
        { n: "Baseplate", p: "Workspace.Baseplate", c: "Part", sh: "Block", pos: [0, -2, 0], sz: [100, 4, 100], col: [95, 135, 85], tr: 0, anc: true, colOn: true, m: "Baseplate" },
        { n: "House", p: "Workspace.House", c: "Part", sh: "Block", pos: [0, 5, 0], sz: [16, 10, 16], col: [215, 195, 175], tr: 0, anc: true, colOn: true, m: "House" },
        { n: "SpawnLocation", p: "Workspace.SpawnLocation", c: "SpawnLocation", sh: "Block", pos: [0, 0.5, 25], sz: [8, 1, 8], col: [160, 160, 160], tr: 0, anc: true, colOn: true, m: "SpawnLocation" },
        { n: "FloatingBox", p: "Workspace.FloatingBox", c: "Part", sh: "Block", pos: [20, 14, 0], sz: [4, 4, 4], col: [230, 160, 40], tr: 0, anc: false, colOn: true, m: "FloatingBox" }
      ]
    };

    const poller = (async () => {
      while (running) {
        const res = await fetch(`${app.baseUrl}/api/bridge/poll?sessionId=${studio.sessionId}&waitMs=200`, {
          headers: { Authorization: `Bearer ${studio.sessionToken}` }
        });
        if (!res.ok) break;
        const data = await res.json();
        for (const cmd of data.commands || []) {
          let result = null;
          if (cmd.tool === "capture_map_snapshot") {
            result = fakeSnapshot;
          } else if (cmd.tool === "set_camera") {
            result = { updated: true, position: [10, 10, 10], lookVector: [0, 0, -1], fov: 65 };
          }
          await fetch(`${app.baseUrl}/api/bridge/result`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${studio.sessionToken}`,
              "X-Roblox-Session-Id": studio.sessionId,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ commandId: cmd.commandId, ok: true, result, durationMs: 3 })
          });
        }
      }
    })();

    const renderRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "render_map_view", arguments: { view: "overview" } }
    });
    assert.equal(renderRes.status, 200);
    assert.notEqual(renderRes.json.result.isError, true);
    const imgBlock = renderRes.json.result.content.find((c) => c.type === "image");
    const txtBlock = renderRes.json.result.content.find((c) => c.type === "text");
    assert.ok(imgBlock, "Expected PNG image content block");
    assert.equal(imgBlock.mimeType, "image/png");
    const pngBytes = Buffer.from(imgBlock.data, "base64");
    assert.equal(pngBytes[0], 137);
    assert.equal(pngBytes[1], 80);
    assert.equal(pngBytes[2], 78);
    assert.equal(pngBytes[3], 71);
    const summary = JSON.parse(txtBlock.text);
    assert.equal(summary.ok, true);
    assert.equal(summary.auditSummary.issueCounts.unanchored, 1);
    assert.equal(summary.auditSummary.issueCounts.floating, 1);

    const auditRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "audit_map", arguments: { rootPath: "Workspace" } }
    });
    const auditPayload = JSON.parse(auditRes.json.result.content[0].text);
    assert.equal(auditPayload.ok, true);
    assert.equal(auditPayload.issueCounts.unanchored, 1);
    assert.equal(auditPayload.issueCounts.floating, 1);

    const camRes = await mcpRpc(app.baseUrl, {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "set_camera", arguments: { focusPath: "Workspace.House" } }
    });
    const camPayload = JSON.parse(camRes.json.result.content[0].text);
    assert.equal(camPayload.ok, true);
    assert.equal(camPayload.result.updated, true);

    running = false;
    await poller;
  } finally {
    await app.close();
  }
});
