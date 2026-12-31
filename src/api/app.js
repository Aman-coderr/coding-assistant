import { ResourceLimitError } from "../utils/resourcePolicy.js";
import { previewProxy } from "./previewProxy.js";
import { accountAuth } from "./accountAuth.js";
import { hashToken } from "./authStore.js";
import express from "express";
import { normalizeAnswer } from "../agentRunner.js";
import { BuildConflict, publicBuild, terminalStatuses } from "./buildService.js";
import { ArtifactUnavailable } from "./projects.js";

export { hashToken };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const idleStatuses = new Set(["waiting", "interrupted", ...terminalStatuses]);

export function createApp({
  store, service, projects, pollMs = 2500, onError = () => {},
  authSettings, requireHttps = false, trustProxyHops = 0,
}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxyHops);
  const json = express.json({ limit: "24kb" });
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.use((req, res, next) => {
    if (requireHttps && !req.secure) return res.status(403).json({ error: "Use HTTPS to access DevForge" });
    next();
  });

  async function authenticate(req, res, next) {
    const token = req.get("authorization")?.match(/^Bearer ([\w-]{43})$/i)?.[1];
    const tokenHash = token && hashToken(token);
    const identity = tokenHash && await store.tokenIdentity(tokenHash);
    if (!identity) return res.status(401).json({ error: "Sign in with a valid DevForge session or access token" });
    req.auth = { ...identity, tokenHash };
    next();
  }

  async function rateLimitOwner(req, _res, next) {
    const wait = await store.allowRequest(req.auth.owner);
    if (wait) throw new ResourceLimitError("Too many requests. Try again shortly.", wait);
    next();
  }

  const accounts = accountAuth(store, authSettings);
  app.post("/auth/register", json, accounts.register);
  app.post("/auth/login", (req, res, next) => {
    if (!req.get("authorization")) return next("route");
    return authenticate(req, res, next);
  }, rateLimitOwner, (req, res) => res.json({ owner: req.auth.owner }));
  app.post("/auth/login", json, accounts.login);
  app.post("/auth/logout", authenticate, async (req, res) => {
    if (req.auth.session) await store.revokeToken(req.auth.tokenHash);
    res.sendStatus(204);
  });
  app.get("/auth/me", authenticate, rateLimitOwner, (req, res) => {
    const { owner, email } = req.auth;
    res.json(email ? { owner, email, emailVerified: false, accountStatus: "active" } : { owner });
  });
  app.get("/auth/session", authenticate, rateLimitOwner, (_req, res) => res.json({ authenticated: true }));
  app.get("/auth/usage", authenticate, rateLimitOwner, async (req, res) => res.json(await store.usage(req.auth.owner)));
  app.use("/build", authenticate, rateLimitOwner);

  app.get("/build/history", async (req, res) => {
    const builds = await store.history(req.auth.owner);
    res.json({ builds: builds.filter(Boolean).map(publicBuild) });
  });

  app.post("/build/start", json, async (req, res) => {
    const requirement = typeof req.body?.requirement === "string" && req.body.requirement.trim();
    if (!requirement || requirement.length > 12000) {
      return res.status(400).json({ error: "requirement must contain 1 to 12000 characters" });
    }
    const build = await service.start(req.auth.owner, requirement);
    res.status(202).json(publicBuild(build));
  });

  app.use("/build/:id", async (req, res, next) => {
    const id = req.params.id;
    const build = uuid.test(id) && await store.get(id);
    if (!build || build.owner !== req.auth.owner) return res.status(404).json({ error: "Build not found" });
    req.build = await store.reconcile(id);
    next();
  });

  app.get("/build/:id/status", (req, res) => res.json(publicBuild(req.build)));
  app.post("/build/:id/respond", json, async (req, res) => {
    const question = req.build.question;
    if (req.build.status !== "waiting" || req.body?.questionId !== question?.id) {
      throw new BuildConflict("There is no matching pending question");
    }
    const answer = normalizeAnswer(question, req.body.answer);
    if (!answer) return res.status(400).json({ error: "Invalid answer" });
    const build = await service.respond(req.build.id, { id: question.id, answer });
    res.status(202).json(publicBuild(build));
  });
  app.post("/build/:id/resume", async (req, res) => {
    const build = await service.resume(req.build.id);
    res.status(202).json(publicBuild(build));
  });
  app.post("/build/:id/cancel", async (req, res) => {
    await service.cancel(req.build.id);
    res.status(202).json({ id: req.build.id, cancellationRequested: true });
  });
  app.get("/build/:id/download", async (req, res) => {
    if (req.build.status !== "completed" || !req.build.artifact) throw new BuildConflict("Project is not ready for download");
    const zip = await projects.download(req.build);
    res.attachment(`devforge-${req.build.id}.zip`).send(Buffer.from(zip));
  });
  app.get("/build/:id/preview", (req, res) => {
    if (!req.build.preview) return res.status(404).json({ error: "No preview is available" });
    const { preview } = req.build;
    return res.json({
      ...preview,
      access: preview.expiresAt && Date.parse(preview.expiresAt) <= Date.now() ? "ended" : preview.access,
    });
  });

  app.all("/build/:id/preview/content/:service{/*asset}",
    express.raw({ type: () => true, limit: "1mb" }), previewProxy(projects));

  app.get("/build/:id/stream", (req, res) => {
    const supplied = req.get("last-event-id") ?? req.query.after ?? "0";
    if (typeof supplied !== "string" || !/^\d{1,15}$/.test(supplied)) {
      return res.status(400).json({ error: "Invalid event cursor" });
    }
    let cursor = Number(supplied);
    let stopped = false;
    let nextPoll;
    let lastHeartbeat = Date.now();
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.write(": connected\n\n");
    res.on("close", () => {
      stopped = true;
      clearTimeout(nextPoll);
    });

    async function poll() {
      if (stopped) return;
      try {
        if (Date.now() - lastHeartbeat >= 15000) {
          if ((await store.tokenIdentity(req.auth.tokenHash))?.owner !== req.auth.owner) return res.end();
          res.write(": heartbeat\n\n");
          lastHeartbeat = Date.now();
        }
        const { build: current, events } = await store.poll(req.build.id, cursor);
        if (stopped) return;
        for (const event of events) {
          if (event.id <= cursor) continue;
          cursor = event.id;
          if (!res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) {
            return res.end();
          }
        }
        if (idleStatuses.has(current.status)) {
          res.write(`event: status\ndata: ${JSON.stringify(publicBuild(current))}\n\n`);
          return res.end();
        }
        nextPoll = setTimeout(poll, pollMs);
      } catch {
        res.end();
      }
    }
    void poll();
  });

  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ResourceLimitError) return res.set("Retry-After", String(error.retryAfter)).status(error.status).json({ error: error.message });
    if (error instanceof BuildConflict) return res.status(409).json({ error: error.message });
    if (error instanceof ArtifactUnavailable) return res.status(410).json({ error: error.message });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON" });
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request body too large" });
    onError("Unhandled API request failure");
    return res.status(503).json({ error: "Service temporarily unavailable" });
  });
  return app;
}
