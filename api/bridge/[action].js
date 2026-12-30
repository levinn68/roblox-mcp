import { getRuntime, handleBridgeAction, sendJson } from "../../src/http/runtime.js";

export default async function handler(req, res) {
  try {
    const runtime = getRuntime();
    const rawAction = req.query?.action;
    const action = Array.isArray(rawAction)
      ? rawAction[0]
      : rawAction || new URL(req.url || "/", "http://localhost").pathname.split("/").filter(Boolean).pop() || "";
    return await handleBridgeAction(req, res, action, runtime);
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      error: { code: "INTERNAL_ERROR", message: err?.message || "Bridge initialization failed" }
    });
  }
}
