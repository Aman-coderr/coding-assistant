export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function normalizeApiUrl(input) {
  let url;
  try { url = new URL(input); }
  catch { throw new Error("Set DEVFORGE_API_URL or use login --api-url with the server URL."); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname)))
      || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS server URL. HTTP is supported for local loopback testing.");
  }
  return url.href.replace(/\/+$/, "");
}

export function createApi(url, token) {
  const base = normalizeApiUrl(url);
  async function request(route, { method = "GET", body, headers, signal, raw = false } = {}) {
    let response;
    try {
      response = await fetch(base + route, {
        method, body, redirect: raw ? "manual" : "error",
        headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
        signal: signal || AbortSignal.timeout(60000),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = new Error(error.name === "TimeoutError"
        ? "DevForge did not respond before the request timed out."
        : "Could not connect to DevForge. Check the server URL and your connection.");
      failure.retryable = true;
      throw failure;
    }
    if (!response.ok && !raw) {
      const payload = await response.json().catch(() => null);
      throw new ApiError(response.status, payload?.error || `DevForge returned HTTP ${response.status}`);
    }
    return response;
  }

  async function json(route, body) {
    const response = await request(route, body === undefined ? undefined : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  }

  return { request, json };
}
