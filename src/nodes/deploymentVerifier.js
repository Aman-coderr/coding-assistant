import { agentLog } from "../utils/agentLog.js";
import { verifyPreview } from "../utils/e2bSandbox.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parse, stringify } from "yaml";
import { getSandboxInfo, getSandboxPath } from "../utils/sandboxManager.js";

export async function deploymentVerifierNode(state) {
  const attempts = (state.deploymentAttempts || 0) + 1;
  const sandboxPath = getSandboxPath(state.sandboxId);
  const outputs = [];
  const reservations = [];
  let runCompose;
  let started = false;

  try {
    if (!sandboxPath) throw new Error("Deployment verification requires a sandbox");
    if (getSandboxInfo(state.sandboxId)?.provider === "e2b") {
      const preview = await verifyPreview(state.sandboxId);
      return {
        deploymentAttempts: attempts,
        deploymentConfig: { provider: "e2b", ...preview },
        sandboxMetadata: getSandboxInfo(state.sandboxId),
        executionResult: { result: "pass", output: "Sandbox services passed HTTP readiness checks", errors: "" },
      };
    }
    const filename = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]
      .find(name => fs.existsSync(path.join(sandboxPath, name)));
    if (!filename) throw new Error("No Compose file found");

    const compose = ["docker", "compose"];
    try {
      run(sandboxPath, compose, ["version"], 10000);
    } catch {
      compose.splice(0, compose.length, "docker-compose");
      run(sandboxPath, compose, ["version"], 10000);
    }
    runCompose = (args, timeout) => run(sandboxPath, compose, ["-f", filename, ...args], timeout);

    const composePath = path.join(sandboxPath, filename);
    const config = parse(fs.readFileSync(composePath, "utf8"), { merge: true });
    const services = config?.services || {};
    const needsBackend = state.clarifiedSpec?.backendRequired !== false;
    if (!services.frontend || (needsBackend && !services.backend)) {
      throw new Error("Compose must define the application services required by the blueprint");
    }
    if (!needsBackend && (services.backend || services.db)) {
      throw new Error("Frontend-only Compose files must omit backend and database services");
    }

    const urls = {};
    for (const [name, service] of Object.entries(services)) {
      const ports = [];
      for (const mapping of service.ports || []) {
        const port = typeof mapping === "object"
          ? { ...mapping }
          : parseShortPort(mapping);
        const published = await reservePort(reservations);
        if (!urls[name] && (!port.protocol || port.protocol === "tcp")) {
          urls[name] = `http://127.0.0.1:${published}`;
        }
        ports.push({ ...port, published: String(published), host_ip: "127.0.0.1" });
      }
      if (ports.length) service.ports = ports;
    }
    if (!urls.frontend || (needsBackend && !urls.backend)) {
      throw new Error("Each application service must publish a TCP port");
    }

    const mongo = state.blueprint?.dbSchema?.databaseType === "MongoDB"
      || /(^|\/)mongo([:@]|$)/.test(services.db?.image || "");
    if (needsBackend) {
      const apiUrl = `${urls.backend}/api`;
      const rootEnv = path.join(sandboxPath, ".env");
      if (!fs.existsSync(rootEnv)) {
        const databaseUrl = mongo ? "mongodb://db:27017/appdb" : "postgresql://postgres:postgres@db:5432/appdb";
        fs.writeFileSync(rootEnv, [
          `DATABASE_URL=${databaseUrl}`,
          "JWT_SECRET=dev-secret-change-in-production",
          "PORT=5000",
          "NODE_ENV=production",
          "",
        ].join("\n"));
      }
      setEnvValue(rootEnv, "VITE_API_URL", apiUrl);
      if (services.frontend.build && typeof services.frontend.build === "object") {
        const args = services.frontend.build.args || {};
        if (Array.isArray(args)) {
          services.frontend.build.args = [...args.filter(arg => !/^VITE_API_URL(?:=|$)/.test(arg)), `VITE_API_URL=${apiUrl}`];
        } else {
          services.frontend.build.args = { ...args, VITE_API_URL: apiUrl };
        }
      }
      setEnvValue(path.join(sandboxPath, "frontend", ".env"), "VITE_API_URL", apiUrl);
    }

    fs.writeFileSync(composePath, stringify(config));

    agentLog.log("Building Compose services...");
    runCompose(["build"], 300000);
    outputs.push("Compose build succeeded");

    await releasePorts(reservations);
    started = true;
    runCompose(["up", "-d"], 60000);
    outputs.push("Compose services started");

    if (needsBackend) {
      const backend = await waitForEndpoint(urls.backend, ["/api/health", "/health", "/api", "/"]);
      if (!backend) throw new Error(`Backend failed its HTTP check at ${urls.backend}`);
      outputs.push(`Backend responded at ${backend}`);
    }

    const frontend = await waitForEndpoint(urls.frontend, ["/"]);
    if (!frontend) throw new Error(`Frontend failed its HTTP check at ${urls.frontend}`);
    outputs.push(`Frontend responded at ${frontend}`);

    if (services.db) {
      const probe = mongo
        ? ["mongosh", "--quiet", "--eval", "db.runCommand({ping:1})"]
        : ["pg_isready", "-U", "postgres"];
      runCompose(["exec", "-T", "db", ...probe], 10000);
      outputs.push("Database is ready");
    }

    return {
      deploymentAttempts: attempts,
      deploymentConfig: { composeCommand: compose.join(" "), filename, urls },
      executionResult: { result: "pass", output: outputs.join("\n"), errors: "" },
    };
  } catch (error) {
    if (started) {
      try {
        runCompose(["down"], 15000);
      } catch (cleanupError) {
        agentLog.warn(`Compose cleanup failed: ${cleanupError.message}`);
      }
    }
    const message = `Deployment verification failed: ${error.message}`;
    return {
      deploymentAttempts: attempts,
      executionResult: { result: "fail", output: outputs.join("\n"), errors: message },
      error: message,
    };
  } finally {
    await releasePorts(reservations);
  }
}

function setEnvValue(envPath, name, value) {
  const contents = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const pattern = new RegExp(`^${name}=.*$`, "gm");
  const setting = `${name}=${value}`;
  fs.writeFileSync(envPath, pattern.test(contents)
    ? contents.replace(pattern, setting)
    : `${contents.trimEnd()}${contents.trim() ? "\n" : ""}${setting}\n`);
}

function parseShortPort(mapping) {
  const [address, protocol = "tcp"] = String(mapping).split("/");
  const target = Number(address.split(":").at(-1));
  if (!Number.isInteger(target) || target < 1 || target > 65535) {
    throw new Error(`Unsupported Compose port mapping: ${mapping}`);
  }
  return { target, protocol };
}

function reservePort(reservations) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      reservations.push(server);
      resolve(server.address().port);
    });
  });
}

async function releasePorts(reservations) {
  await Promise.all(reservations.splice(0).map(server => new Promise(resolve => server.close(resolve))));
}

function run(cwd, [program, ...prefix], args, timeout) {
  try {
    return execFileSync(program, [...prefix, ...args], { cwd, timeout, encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    throw new Error(detail ? detail.slice(-1500) : error.message);
  }
}

async function waitForEndpoint(origin, paths) {
  const deadline = Date.now() + 20000;
  do {
    for (const route of paths) {
      const url = new URL(route, origin);
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        await response.body?.cancel();
        if (response.ok) return url.href;
      } catch {
        // The container may still be starting.
      }
    }
    if (Date.now() < deadline) await delay(500);
  } while (Date.now() < deadline);
  return null;
}

export function deploymentVerifierRouter(state) {
  return state.executionResult?.result === "pass" && !state.error ? "presentToUser" : "__end__";
}
