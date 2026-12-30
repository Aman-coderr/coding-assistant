import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ArtifactUnavailable } from "./projects.js";

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export function previewProxy(projects) {
  return async (req, res) => {
    if (!methods.has(req.method)) return res.sendStatus(405);
    const { service } = req.params;
    if (!["frontend", "backend"].includes(service)) throw new ArtifactUnavailable("Preview service is unavailable");
    const basePath = `/build/${req.build.id}/preview/content/${service}`;
    if (!req.originalUrl.startsWith(basePath)) return res.sendStatus(400);
    const target = await projects.previewTarget(req.build, service);
    const origin = new URL(target.url);
    const suffix = req.originalUrl.slice(basePath.length);
    const requested = new URL(suffix || "/", origin);
    if (requested.origin !== origin.origin) return res.sendStatus(400);
    const headers = { "e2b-traffic-access-token": target.token };
    for (const key of ["accept", "content-type", "cookie", "range"]) {
      const value = req.get(key);
      if (value) headers[key] = value;
    }
    const appAuth = req.get("x-devforge-app-authorization");
    if (appAuth) headers.authorization = appAuth;
    const upstream = await fetch(requested, {
      method: req.method, headers, redirect: "manual",
      body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body,
      signal: AbortSignal.timeout(30000),
    });
    for (const key of ["content-type", "content-range", "accept-ranges", "content-security-policy"]) {
      if (upstream.headers.has(key)) res.set(key, upstream.headers.get(key));
    }
    const location = upstream.headers.get("location");
    if (location) {
      const redirect = new URL(location, requested);
      if (redirect.origin !== origin.origin || redirect.pathname.startsWith("//")) {
        await upstream.body?.cancel();
        return res.sendStatus(502);
      }
      res.set("Location", redirect.pathname + redirect.search + redirect.hash);
    }
    for (const cookie of upstream.headers.getSetCookie()) {
      res.append("Set-Cookie", cookie.replace(/;\s*domain=[^;]*/gi, ""));
    }
    res.status(upstream.status);
    if (!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body), res);
  };
}
