import { getRuntime, handleHealthRequest, sendJson } from "../src/http/runtime.js";

export default async function handler(req, res) {
  try {
    const runtime = getRuntime();
    return await handleHealthRequest(req, res, runtime);
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      error: err?.message || "Health check failed"
    });
  }
}
