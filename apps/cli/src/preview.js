import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const sessionCookie = "devforge_preview_session";
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

async function requestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Preview request exceeds 1 MiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function openPreview(api, id) {
  const route = `/build/${id}/preview`;
  const preview = await api.json(route);
  if (preview.access !== "private" || !preview.services?.length) {
    throw new Error("The temporary preview is unavailable or has ended.");
  }
  const secret = randomBytes(24).toString("base64url");
  const entry = `/_devforge_preview/${secret}`;
  const controller = new AbortController();
  let host;
  const server = createServer(async (req, res) => {
    if (req.headers.host !== host || !req.url?.startsWith("/") || req.url.startsWith("//")
        || req.headers["sec-fetch-site"] === "cross-site"
        || req.headers.origin && req.headers.origin !== `http://${host}`) {
      return res.writeHead(403).end();
    }
    if (req.url === entry && req.method === "GET") {
      res.setHeader("Set-Cookie", `${sessionCookie}=${secret}; Path=/; HttpOnly; SameSite=Strict`);
      return res.writeHead(303, { Location: "/", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" }).end();
    }
    const cookies = (req.headers.cookie || "").split(";").map(cookie => cookie.trim());
    if (!cookies.includes(`${sessionCookie}=${secret}`)) return res.writeHead(403).end("Open the preview URL printed by devforge.");
    if (!methods.has(req.method)) return res.writeHead(405).end();
    const backend = preview.services.includes("backend");
    const useBackend = backend && (!preview.services.includes("frontend") || /^\/api(?:\/|\?|$)/.test(req.url));
    const service = useBackend ? "backend" : "frontend";
    const headers = {};
    for (const key of ["accept", "content-type", "range"]) {
      if (req.headers[key]) headers[key] = req.headers[key];
    }
    if (req.headers.authorization) headers["x-devforge-app-authorization"] = req.headers.authorization;
    const appCookies = cookies.filter(cookie => cookie && !cookie.startsWith(`${sessionCookie}=`)).join("; ");
    if (appCookies) headers.cookie = appCookies;

    try {
      const body = await requestBody(req);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
      const upstream = await api.request(`${route}/content/${service}${req.url}`, {
        headers, method: req.method, body, raw: true, signal,
      });
      for (const key of ["content-type", "location", "content-range", "accept-ranges", "content-security-policy"]) {
        if (upstream.headers.has(key)) res.setHeader(key, upstream.headers.get(key));
      }
      const setCookies = upstream.headers.getSetCookie().filter(cookie => !cookie.startsWith(`${sessionCookie}=`));
      if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.writeHead(upstream.status);
      if (!upstream.body) return res.end();
      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch {
      if (!res.headersSent) res.writeHead(502).end("DevForge could not reach the temporary preview.");
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = `127.0.0.1:${server.address().port}`;
  const close = () => {
    controller.abort();
    server.close();
    server.closeAllConnections();
  };
  const remaining = Date.parse(preview.expiresAt) - Date.now();
  const timer = setTimeout(close, Math.min(Math.max(remaining || 1000, 0), 2147483647));
  timer.unref();
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  server.once("close", () => {
    clearTimeout(timer);
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  });
  console.log(`Preview: http://${host}${entry}`);
  console.log("Keep this command open while using the preview. Press Ctrl+C to close it.");
}
