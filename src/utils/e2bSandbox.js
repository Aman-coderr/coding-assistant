import { integerSetting } from "./resourcePolicy.js";
import { agentContext, agentLog } from "./agentLog.js";
import { generateCreateTableSQL } from "./databaseSchema.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { FileNotFoundError, Sandbox, SandboxNotFoundError } from "e2b";

const workspace = "/app";
const projectLimit = () => integerSetting("MAX_PROJECT_BYTES", 25 * 1024 * 1024, { max: 25 * 1024 * 1024 });
const maxCommandMs = () => integerSetting("MAX_COMMAND_TIMEOUT_MS", 120000, { max: 120000 });
const sandboxes = new Map();
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ignored = new Set([".git", "node_modules", "dist", ".cache", "coverage", "logs", ".npmrc", "tmp", ".vite"]);
const excluded = name => ignored.has(name) || name.endsWith(".log") || (/^\.env(?:\.|$)/.test(name) && name !== ".env.example");

export function e2bSettings() {
  const provider = process.env.SANDBOX_PROVIDER || "docker";
  if (!["docker", "e2b"].includes(provider)) throw new Error("SANDBOX_PROVIDER must be docker or e2b");
  if (provider !== "e2b") return null;
  if (!process.env.E2B_API_KEY) throw new Error("E2B_API_KEY is required for the E2B sandbox provider");
  const timeoutMs = Number(process.env.SANDBOX_TIMEOUT_MS || 1200000);
  const previewMs = Number(process.env.PREVIEW_TIMEOUT_MS || 300000);
  if (![timeoutMs, previewMs].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("Sandbox and preview timeouts must be positive integers in milliseconds");
  }
  return { timeoutMs, previewMs };
}

function entry(id) {
  const sandbox = sandboxes.get(id);
  if (!sandbox) throw new Error("E2B sandbox is unavailable. Reconnect using its saved ID.");
  return sandbox;
}

async function register(client) {
  const info = await client.getInfo();
  const metadata = {
    id: client.sandboxId,
    provider: "e2b",
    workspacePath: workspace,
    createdAt: info.startedAt.toISOString(),
    expiresAt: info.endAt.toISOString(),
    status: info.state,
  };
  sandboxes.set(client.sandboxId, { client, metadata });
  return client.sandboxId;
}

export async function createSandbox(dependencies, dbSchema, threadId) {
  const { timeoutMs } = e2bSettings();
  const context = agentContext();
  context?.signal?.throwIfAborted();
  await context?.resources?.reserveSandbox(timeoutMs);
  context?.signal?.throwIfAborted();
  const client = await Sandbox.create({
    template: process.env.E2B_TEMPLATE || "base",
    timeoutMs,
    idempotencyKey: threadId,
    network: process.env.E2B_PUBLIC_PREVIEWS === "true"
      ? { allowPublicTraffic: true, exposeLocalhostPorts: false }
      : { allowPublicTraffic: false },
  });
  try {
    agentLog.diagnostic("info", "sandbox_setup", { node: "setupSandbox", status: "provisioned", provider: "e2b" });
    await context?.resources?.trackSandbox(client.sandboxId);
    context?.signal?.throwIfAborted();
    const id = await register(client);
    const result = await setupCommand("workspace", id, 'test -d /app && test -w /app || sudo install -d -o "$(id -u)" -g "$(id -g)" /app', 10000, "/");
    if (result.exitCode) throw new Error("The E2B template must provide a writable /app workspace");
    for (const name of ["backend", "frontend"]) {
      const config = dependencies?.[name];
      if (!config) continue;
      const scripts = name === "backend"
        ? { start: "node src/index.js", dev: "nodemon src/index.js" }
        : { dev: "vite", build: "vite build", preview: "vite preview" };
      await writeFile(id, `${name}/package.json`, JSON.stringify({
        name: config.name || name, version: "1.0.0", type: "module", scripts,
        dependencies: config.dependencies || {}, devDependencies: config.devDependencies || {},
      }, null, 2));
    }

    if (dependencies?.backend) {
      const dbUrl = await initializeDatabase(id, dbSchema);
      await writeFile(id, "backend/.env", [
        "PORT=5000", ...(dbUrl ? [`DATABASE_URL=${dbUrl}`] : []),
        `JWT_SECRET=${randomUUID()}`, "NODE_ENV=development", "",
      ].join("\n"));
    }
    await writeFile(id, ".gitignore", "node_modules/\n.env\n.env.*\n!.env.example\ndist/\n");
    const git = await setupCommand("git_init", id, "git init -q && git config user.email sandbox@devforge.invalid && git config user.name DevForge");
    if (git.exitCode) throw new Error("The E2B template must include Git");
    return id;
  } catch (error) {
    sandboxes.delete(client.sandboxId);
    await client.kill().catch(cleanupError => agentLog.diagnostic("error", "sandbox_cleanup_failed", {
      node: "setupSandbox", error: cleanupError,
    }));
    throw error;
  }
}

function setupCommand(stage, id, command, timeout, cwd) {
  return executeCommand(id, command, timeout, cwd, undefined, (error, exitCode, stderr) => {
    const reason = stage === "mongodb_probe" && /mongosh: (?:command )?not found/i.test(stderr)
      ? "mongosh_missing" : stage === "mongodb_probe" && /ECONNREFUSED/i.test(stderr)
        ? "mongodb_connection_refused" : undefined;
    agentLog.diagnostic("error", "sandbox_command_failed", { node: "setupSandbox", stage, exitCode, reason, error });
  });
}

async function initializeDatabase(id, schema) {
  if (!schema?.tables?.length) return null;
  if (/^mongodb$/i.test(schema.databaseType)) {
    const mongoUrl = "mongodb://127.0.0.1:27017/appdb";
    const probe = await setupCommand("mongodb_probe", id, `mongosh '${mongoUrl}' --quiet --eval 'quit(db.runCommand({ping: 1}).ok ? 0 : 1)'`, 10000);
    if (probe.exitCode) throw new Error("MongoDB builds require an E2B template with mongosh and MongoDB listening on port 27017");
    return mongoUrl;
  }
  if (!/^postgresql$/i.test(schema.databaseType)) throw new Error("Unsupported database in blueprint");

  const socket = "/tmp/devforge-postgres";
  const databaseUrl = `postgresql://postgres@localhost/appdb?host=${encodeURIComponent(socket)}`;
  const start = await setupCommand("postgres_start", id, `set -eu
find_initdb() { command -v initdb || find /usr/lib/postgresql -name initdb 2>/dev/null | sort -V | tail -1; }
init="$(find_initdb)"
if [ -z "$init" ]; then
  sudo -n apt-get update -qq
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql
  init="$(find_initdb)"
fi
if [ -z "$init" ]; then echo 'PostgreSQL binaries not found' >&2; exit 1; fi
export PATH="$(dirname "$init"):$PATH"
install -d -m 0700 ${socket}
if ! pg_isready -q -h ${socket}; then
  data="$(mktemp -d /tmp/devforge-pgdata.XXXXXX)"
  initdb -D "$data" -U postgres --auth=trust >/dev/null
  pg_ctl -D "$data" -l "$data/server.log" -o "-c listen_addresses='' -k ${socket}" -w start
  createdb -h ${socket} -U postgres appdb
fi
psql '${databaseUrl}' -v ON_ERROR_STOP=1 -c 'SELECT 1'`, 120000);
  if (start.exitCode) throw new Error(`PostgreSQL setup failed: ${start.stderr.slice(-1200)}`);

  const sqlFile = `/tmp/devforge-schema-${randomUUID()}.sql`;
  await entry(id).client.files.write(sqlFile, generateCreateTableSQL(schema));
  try {
    const result = await setupCommand("postgres_schema", id, `psql '${databaseUrl}' -v ON_ERROR_STOP=1 --single-transaction -f ${sqlFile}`, 15000);
    if (result.exitCode) throw new Error(`PostgreSQL schema initialization failed: ${result.stderr.slice(-1200)}`);
  } finally {
    await executeCommand(id, `rm -f -- ${sqlFile}`, 5000);
  }
  return databaseUrl;
}

export async function reconnectSandbox(id) {
  try {
    await register(await Sandbox.connect(id));
    return true;
  } catch (error) {
    if (error instanceof SandboxNotFoundError) return false;
    throw error;
  }
}

export function getSandboxInfo(id) {
  const metadata = sandboxes.get(id)?.metadata;
  return metadata && { ...metadata, path: workspace, executionAvailable: true };
}

async function checkedPath(id, file, exactPath = false) {
  if (typeof file !== "string" || !file || /[\x00-\x1f\\]/.test(file)
    || path.posix.isAbsolute(file) || file.split("/").includes("..")) {
    throw new Error("Expected a workspace-relative file path");
  }
  const target = path.posix.join(workspace, file);
  if (!target.startsWith(`${workspace}/`)) throw new Error("File path is outside the workspace");
  const result = await executeCommand(id, `realpath -m -- ${quote(target)}`, 5000);
  const resolved = result.stdout.trim();
  if (result.exitCode || !resolved.startsWith(`${workspace}/`)) {
    throw new Error("File path resolves outside the workspace");
  }
  if (exactPath && resolved !== target) throw new Error("Repair paths must not contain symbolic links");
  return resolved;
}

export async function writeFile(id, file, content, { exactPath = false } = {}) {
  const { client } = entry(id);
  if (Buffer.byteLength(content) > projectLimit()) throw new Error("File exceeds the project size limit");
  await client.files.write(await checkedPath(id, file, exactPath), content);
}

export async function readFile(id, file, { exactPath = false } = {}) {
  const { client } = entry(id);
  try {
    const stream = await client.files.read(await checkedPath(id, file, exactPath), { format: "stream", signal: agentContext()?.signal });
    const chunks = [];
    const limit = projectLimit();
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > limit) throw new Error("File exceeds the project size limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size).toString("utf8");
  } catch (error) {
    if (error instanceof FileNotFoundError) return null;
    throw error;
  }
}

export async function deleteFile(id, file) {
  return entry(id).client.files.remove(await checkedPath(id, file));
}

export async function getFileList(id) {
  const result = await executeCommand(id, "find -P . -type d \\( -name node_modules -o -name .git \\) -prune -o -type f -print0", 10000, workspace, 1024 * 1024);
  if (result.exitCode || result.truncated) throw new Error("Could not enumerate workspace files within the output limit");
  return result.stdout.split("\0").filter(Boolean).map(file => file.slice(2));
}

export async function executeCommand(id, command, timeout = 30000, cwd = workspace, limit = 65536, onFailure) {
  const { client } = entry(id);
  let stdout = "";
  let stderr = "";
  let truncated = false;
  const append = (output, chunk) => {
    if (output.length + chunk.length > limit) truncated = true;
    return output.length < limit ? (output + chunk).slice(0, limit) : output;
  };
  try {
    const duration = Math.min(timeout, maxCommandMs());
    const bounded = `timeout --kill-after=2s ${duration / 1000}s bash -lc ${quote(command)}`;
    const { exitCode } = await client.commands.run(bounded, {
      cwd, timeoutMs: duration + 3000, retainOutput: false, signal: agentContext()?.signal,
      onStdout: data => { stdout = append(stdout, data); },
      onStderr: data => { stderr = append(stderr, data); },
    });
    return { stdout, stderr, exitCode, truncated };
  } catch (error) {
    const exitCode = error.exitCode || 1;
    onFailure?.(error, exitCode, stderr);
    return { stdout, stderr: stderr || String(error.message).slice(0, limit), exitCode, truncated };
  }
}

export async function healthCheck(id) {
  const result = await executeCommand(id, "test -w /app && node --version && npm --version && git --version && python3 --version && curl --version", 10000,
    workspace, undefined, (error, exitCode) => agentLog.diagnostic("error", "sandbox_command_failed", {
      node: "sandboxHealthCheck", stage: "health_probe", exitCode, error,
    }));
  const missingTool = /\b(node|npm|git|python3|curl): (?:command )?not found\b/.exec(result.stderr)?.[1];
  return {
    healthy: !result.exitCode,
    failures: result.exitCode ? [result.stderr || "Workspace, Node, npm, Git, Python 3, or curl unavailable"] : [],
    sandboxPath: workspace,
    exitCode: result.exitCode,
    reason: missingTool ? `${missingTool}_missing` : result.exitCode ? "health_probe_failed" : undefined,
  };
}

const sizeCheck = `import json, os, stat, sys
ignored = set(json.loads(sys.argv[1]))
limit = int(sys.argv[2])
count = total = 0
for root, dirs, names in os.walk(".", followlinks=False):
    dirs[:] = [name for name in dirs if name not in ignored]
    for name in names:
        if name in ignored or name.endswith(".log") or (name != ".env.example" and (name == ".env" or name.startswith(".env."))):
            continue
        entry = os.lstat(os.path.join(root, name))
        if stat.S_ISREG(entry.st_mode):
            count += 1
            total += entry.st_size
            if total > limit or count > 10000:
                raise ValueError("Workspace exceeds the configured project size or file-count limit")
`;

export async function snapshot(id, message) {
  const check = await executeCommand(id, `python3 -I -c ${quote(sizeCheck)} ${quote(JSON.stringify([...ignored]))} ${projectLimit()}`, 10000);
  if (check.exitCode) return { success: false, error: check.stderr || "Could not verify the project size" };
  const tag = `devforge-${randomUUID()}`;
  const result = await executeCommand(id, `git add -A && git commit -qm ${quote(message)} --allow-empty && git tag ${tag}`);
  return result.exitCode ? { success: false, error: result.stderr } : { success: true, tag, message };
}

export async function rollback(id, tag) {
  if (!/^devforge-[0-9a-f-]{36}$/.test(tag)) return { success: false, error: "Invalid snapshot tag" };
  const result = await executeCommand(id, `git checkout -qf refs/tags/${tag} && git clean -fd`);
  return result.exitCode ? { success: false, error: result.stderr } : { success: true, rolledBackTo: tag };
}

export function getPreviewUrl(id, port) {
  return `https://${entry(id).client.getHost(port)}`;
}

export async function verifyPreview(id) {
  const { client, metadata } = entry(id);
  const publicPreview = process.env.E2B_PUBLIC_PREVIEWS === "true";
  const urls = {};
  const started = [];
  try {
    for (const [service, port] of [["backend", 5000], ["frontend", 5173]]) {
      const manifest = await readFile(id, `${service}/package.json`);
      if (!manifest) continue;
      const install = await executeCommand(id, `cd /app/${service} && npm install --no-audit --no-fund`, 120000);
      if (install.exitCode) throw new Error(`${service} dependency installation failed: ${install.stderr.slice(-1500)}`);

      const command = service === "backend" ? "npm start" : "npm run dev -- --host 0.0.0.0 --strictPort";
      const envs = { PORT: String(port), HOST: "0.0.0.0" };
      if (service === "frontend") {
        const build = await executeCommand(id, "cd /app/frontend && npm run build", 120000);
        if (build.exitCode) throw new Error(`Frontend build failed: ${build.stderr.slice(-1500)}`);
      }
      if (service === "frontend") {
        envs.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = client.getHost(port);
        if (Object.hasOwn(urls, "backend")) envs.VITE_API_URL = publicPreview ? `${urls.backend}/api` : "/api";
      }
      started.push(await client.commands.run(command, {
        background: true,
        cwd: `${workspace}/${service}`,
        timeoutMs: 0,
        retainOutput: false,
        envs,
      }));
      const routes = service === "backend" ? "/api/health /health /api /" : "/";
      const probe = await executeCommand(id, `for attempt in $(seq 1 10); do
        for route in ${routes}; do
          curl -fsS --max-time 1 "http://127.0.0.1:${port}$route" >/dev/null 2>&1 && exit 0
        done
        sleep 1
      done
      exit 1`, 20000);
      if (probe.exitCode) throw new Error(`${service} did not pass its HTTP readiness check on port ${port}`);
      urls[service] = publicPreview ? getPreviewUrl(id, port) : null;
    }
    if (!Object.keys(urls).length) throw new Error("No backend or frontend package.json found");
    metadata.preview = { urls, public: publicPreview };
    return metadata.preview;
  } catch (error) {
    await Promise.allSettled(started.map(handle => handle.kill()));
    throw error;
  }
}

export async function limitPreviewLifetime(id) {
  const { client, metadata } = entry(id);
  const info = await client.getInfo();
  const remaining = info.endAt.getTime() - Date.now();
  metadata.expiresAt = info.endAt.toISOString();
  if (remaining <= 0) return;
  const retention = Math.min(remaining, e2bSettings().previewMs);
  await client.setTimeout(retention);
  metadata.expiresAt = new Date(Date.now() + retention).toISOString();
}

// Run the standard-library archiver inside the guest. The backend only receives
// the finished archive, and the guest enforces the source-size limit first.
const archiveScript = `import json, pathlib, stat, sys, zipfile

workspace = pathlib.Path.cwd().resolve()
archive, manifest = map(pathlib.Path, sys.argv[1:3])
limit = int(sys.argv[3])
total = 0
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
    for name in json.loads(manifest.read_text()):
        source = workspace / name
        if source.resolve() != source or not source.is_relative_to(workspace):
            raise ValueError("Archive entry is outside the workspace or is a symlink")
        if not stat.S_ISREG(source.stat().st_mode):
            raise ValueError("Archive entry is not a regular file")
        with source.open("rb") as file:
            data = file.read(limit - total + 1)
        total += len(data)
        if total > limit:
            raise ValueError("Project exceeds the configured source size limit")
        output.writestr(name, data)
if archive.stat().st_size > limit:
    raise ValueError("Project archive exceeds the configured size limit")
`;

export async function exportProject(id) {
  const files = (await getFileList(id)).filter(file => !file.split("/").some(excluded));
  if (!files.length || files.length > 10000) throw new Error("Workspace must contain 1 to 10000 exportable files");
  const zip = `/tmp/devforge-${randomUUID()}.zip`;
  const manifest = `${zip}.json`;
  const { client } = entry(id);
  try {
    await client.files.write(manifest, JSON.stringify(files));
    const result = await executeCommand(id, `python3 -I -c ${quote(archiveScript)} ${zip} ${manifest} ${projectLimit()}`, 30000);
    if (result.exitCode) throw new Error(`ZIP export failed: ${result.stderr.slice(-1200)}`);
    return await client.files.read(zip, { format: "bytes" });
  } finally {
    await executeCommand(id, `rm -f -- ${zip} ${manifest}`, 5000);
  }
}

export async function destroySandbox(id) {
  const known = sandboxes.get(id);
  try {
    if (known) await known.client.kill({ requestTimeoutMs: 10000 });
    else await Sandbox.kill(id, { requestTimeoutMs: 10000 });
    sandboxes.delete(id);
  } catch (error) {
    if (!(error instanceof SandboxNotFoundError)) throw error;
    sandboxes.delete(id);
  }
}

export function privatePreviewTarget(id, service) {
  const port = service === "frontend" ? 5173 : service === "backend" ? 5000 : null;
  if (!port) throw new Error("Unknown preview service");
  const { client } = entry(id);
  return { url: `https://${client.getHost(port)}`, token: client.trafficAccessToken };
}

const restoreScript = `import pathlib, posixpath, shutil, stat, sys, zipfile

root = pathlib.Path.cwd().resolve()
limit = int(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as archive:
    entries = archive.infolist()
    if len(entries) > 10000 or sum(entry.file_size for entry in entries) > limit:
        raise ValueError("Backup exceeds the workspace limits")
    seen = set()
    for entry in entries:
        name = entry.filename.rstrip("/")
        parts = name.split("/")
        excluded = {".git", "node_modules", "dist", ".cache", "coverage", "logs", ".npmrc", "tmp", ".vite"}
        if (not name or chr(92) in name or posixpath.isabs(name) or any(
            not part or part in {".", ".."} or part in excluded or part.endswith(".log")
            or (part != ".env.example" and (part == ".env" or part.startswith(".env."))) for part in parts
        )):
            raise ValueError("Unsafe path in workspace backup")
        destination = root.joinpath(*parts)
        kind = stat.S_IFMT(entry.external_attr >> 16)
        if (destination in seen or destination.resolve() != destination
            or kind not in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG)):
            raise ValueError("Unsafe or duplicate entry in workspace backup")
        seen.add(destination)
        if entry.is_dir():
            destination.mkdir(parents=True, exist_ok=True)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, destination.open("wb") as output:
                shutil.copyfileobj(source, output)
`;

export async function importProject(id, archive) {
  const limit = projectLimit();
  if (archive.byteLength > limit) throw new Error("Backup exceeds the project size limit");
  const zip = `/tmp/devforge-restore-${randomUUID()}.zip`;
  const { client } = entry(id);
  try {
    await client.files.write(zip, new Uint8Array(archive));
    const result = await executeCommand(id, `python3 -I -c ${quote(restoreScript)} ${zip} ${limit}`, 30000);
    if (result.exitCode) throw new Error("Could not safely restore the project archive");
    for (const service of ["backend", "frontend"]) {
      if (!await readFile(id, `${service}/package.json`)) continue;
      const install = await executeCommand(id, `cd /app/${service} && npm install --no-audit --no-fund`, 120000);
      if (install.exitCode) throw new Error(`Could not install restored ${service} dependencies`);
    }
  } finally {
    await executeCommand(id, `rm -f -- ${zip}`, 5000);
  }
}
