import { createR2Storage } from "./r2Storage.js";
import { integerSetting, resourcePolicy } from "../utils/resourcePolicy.js";
import "dotenv/config";
import { buildGraph, createCheckpointer } from "../config/graph.js";
import { createAgentRunner } from "../agentRunner.js";
import { initGemini } from "../utils/gemini.js";
import { e2bSettings } from "../utils/e2bSandbox.js";
import { accountAuthSettings } from "./accountAuth.js";
import { createApp } from "./app.js";
import { createBuildService } from "./buildService.js";
import { createBuildStore } from "./buildStore.js";
import { createProjects } from "./projects.js";

async function start() {
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required for hosted execution");
  const sandboxSettings = e2bSettings();
  if (!sandboxSettings) throw new Error("Set SANDBOX_PROVIDER=e2b for hosted execution");
  if (process.env.E2B_PUBLIC_PREVIEWS === "true") throw new Error("Hosted executions require private E2B sandboxes");
  initGemini(process.env.GEMINI_API_KEY);
  const port = Number(process.env.PORT || 3000);
  const tokenBudget = Number(process.env.TOKEN_BUDGET || 2);
  const timeoutMs = Number(process.env.BUILD_TIMEOUT_MS || 1500000);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isFinite(tokenBudget)
      || tokenBudget <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error("PORT, TOKEN_BUDGET, or BUILD_TIMEOUT_MS is invalid");
  }
  const policy = { ...resourcePolicy(), sandboxReservationMs: sandboxSettings.timeoutMs };
  const authSettings = accountAuthSettings();
  const requireHttps = process.env.NODE_ENV === "production";
  const trustProxyHops = integerSetting("TRUST_PROXY_HOPS", 0, { min: 0, max: 10 });
  if (requireHttps && process.env.RENDER === "true" && trustProxyHops === 0) {
    console.warn("DevForge will reject HTTPS requests forwarded by Render. Set TRUST_PROXY_HOPS=1 for the Free web service defined in render.yaml.");
  }
  integerSetting("MAX_TASK_RETRIES", 2, { min: 0, max: 20 });
  integerSetting("MAX_COMMAND_TIMEOUT_MS", 120000, { max: 120000 });
  integerSetting("MAX_PROJECT_BYTES", 25 * 1024 * 1024, { max: 25 * 1024 * 1024 });
  const storage = createR2Storage();
  const checkpointer = await createCheckpointer();
  const store = createBuildStore(checkpointer.client, 45000, policy);
  const runner = createAgentRunner(buildGraph({ checkpointer }));
  const projects = createProjects(process.env.PROJECT_DIR, storage);
  const onError = message => console.error(message);
  const onDiagnostic = record => {
    const line = JSON.stringify(record);
    if (record.level === "error") console.error(line);
    else console.log(line);
  };
  onDiagnostic({ level: "info", event: "sandbox_configuration", provider: "e2b",
    template: process.env.E2B_TEMPLATE ? "configured" : "base", publicPreviews: false,
    timeoutMs: sandboxSettings.timeoutMs,
  });
  const service = createBuildService({
    store, runner, projects, tokenBudget, timeoutMs, maxOutputTokens: policy.llmOutputTokens, onError, onDiagnostic,
  });
  const server = createApp({
    store, service, projects, onError, authSettings, trustProxyHops, requireHttps,
  }).listen(port, "0.0.0.0", () => {
    console.log(`DevForge API listening on port ${port}`);
  });
  let sweeping = false;
  const sweep = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try { await service.sweep(); }
    catch { onError("Could not check sandbox cleanup"); }
    finally { sweeping = false; }
  }, 60000);
  sweep.unref();
  server.once("error", async () => {
    clearInterval(sweep);
    console.error("Could not start the API listener");
    await checkpointer.end();
    process.exitCode = 1;
  });
  function shutdown() {
    clearInterval(sweep);
    server.close();
    server.closeAllConnections();
    void checkpointer.end().catch(() => {});
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
