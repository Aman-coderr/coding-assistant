import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractArchive } from "../src/archive.js";
import { normalizeApiUrl } from "../src/api.js";

const valid = Buffer.from("UEsDBBQAAAAAAAAAIQAuV2BaEAAAABAAAAAOAAAAd2ViL2luZGV4Lmh0bWw8aDE+Rml4dHVyZTwvaDE+UEsBAhQDFAAAAAAAAAAhAC5XYFoQAAAAEAAAAA4AAAAAAAAAAAAAAIABAAAAAHdlYi9pbmRleC5odG1sUEsFBgAAAAABAAEAPAAAADwAAAAAAA==", "base64");
const traversal = Buffer.from("UEsDBBQAAAAAAAAAIQD7OSuCAwAAAAMAAAAJAAAALi4vZXNjYXBlYmFkUEsBAhQDFAAAAAAAAAAhAPs5K4IDAAAAAwAAAAkAAAAAAAAAAAAAAIABAAAAAC4uL2VzY2FwZVBLBQYAAAAAAQABADcAAAAqAAAAAAA=", "base64");
const symlink = Buffer.from("UEsDBBQAAAAAAAAAIQCjZRntCQAAAAkAAAAEAAAAbGluay4uL2VzY2FwZVBLAQIUAxQAAAAAAAAAIQCjZRntCQAAAAkAAAAEAAAAAAAAAAAAAAD/oQAAAABsaW5rUEsFBgAAAAABAAEAMgAAACsAAAAAAA==", "base64");

test("ZIP extraction bounds paths, rejects links, and never overwrites a destination", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "devforge-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = path.join(root, "project");
  await extractArchive(new Response(valid), destination);
  assert.equal(await readFile(path.join(destination, "web/index.html"), "utf8"), "<h1>Fixture</h1>");
  await assert.rejects(extractArchive(new Response(valid), destination), /already exists/);
  await assert.rejects(extractArchive(new Response(traversal), path.join(root, "traverse")), /relative path|unsafe file path/);
  await assert.rejects(extractArchive(new Response(symlink), path.join(root, "symlink")), /link or special file/);
  await assert.rejects(stat(path.join(root, "escape")), { code: "ENOENT" });
});

test("the client only sends credentials to HTTPS or a loopback server", () => {
  assert.equal(normalizeApiUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
  assert.throws(() => normalizeApiUrl("http://example.com"), /HTTPS/);
  assert.throws(() => normalizeApiUrl("https://user:pass@example.com"), /HTTPS/);
});

test("CLI login, event following, download, preview, history, cancel, and logout", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "devforge-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const token = "a".repeat(43);
  const id = "00000000-0000-4000-8000-000000000001";
  let status = "queued";
  const cursors = [];
  let simulateLostLease = false;
  let resumeCount = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    const result = data => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.url === "/auth/login") return result({ owner: "fixture" });
    if (req.url === "/auth/usage") return result({ buildsUsedToday: 3, dailyBuildLimit: null, remainingBuilds: null, activeBuilds: 0 });
    if (req.url === "/build/start") return result({ id, status: "queued" });
    if (req.url === "/build/history") return result({ builds: [{ id, status }] });
    if (req.url.endsWith("/status")) return result({ id, status, downloadAvailable: true, preview: { access: "private" } });
    if (req.url.endsWith("/resume")) {
      resumeCount++;
      status = "completed";
      return result({ id, status });
    }
    if (req.url.endsWith("/stream")) {
      cursors.push(req.headers["last-event-id"]);
      if (simulateLostLease) {
        simulateLostLease = false;
        status = "interrupted";
        return res.writeHead(200, { "content-type": "text/event-stream" }).end();
      }
      if (cursors.length === 1) {
        status = "running";
        return res.writeHead(200, { "content-type": "text/event-stream" }).end(
          'id: 1\nevent: agent_started\ndata: {"type":"agent_started","agent":"plannerAgent"}\n\n' +
          'id: 2\nevent: phase_repair\ndata: {"type":"phase_repair","message":"Phase 1 repair 1/3 scheduled. Verification command exited 1 (ERR_MODULE_NOT_FOUND mongoose)."}\n\n',
        );
      }
      status = "completed";
      return res.writeHead(200, { "content-type": "text/event-stream" }).end(
        'id: 1\nevent: agent_started\ndata: {"type":"agent_started","agent":"duplicate"}\n\n',
      );
    }
    if (req.url.endsWith("/download")) return res.writeHead(200, { "content-type": "application/zip" }).end(valid);
    if (req.url.endsWith("/preview")) return result({ access: "private", services: ["frontend", "backend"], expiresAt: new Date(Date.now() + 30000).toISOString() });
    if (req.url.endsWith("/preview/content/frontend/")) return res.end("preview home");
    if (req.url.endsWith("/preview/content/backend/api/notes")) return res.end("preview api");
    if (req.url.endsWith("/cancel")) return result({ id, cancellationRequested: true });
    return res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const bin = fileURLToPath(new URL("../src/index.js", import.meta.url));

  function cli(args, stdin = "") {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      env: { ...process.env, DEVFORGE_CONFIG_DIR: path.join(root, "config") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(stdin);
    return child;
  }

  async function run(args, stdin) {
    const child = cli(args, stdin);
    const output = [];
    child.stdout.on("data", data => output.push(data));
    child.stderr.on("data", data => output.push(data));
    const code = await new Promise(resolve => child.once("close", resolve));
    assert.equal(code, 0, Buffer.concat(output).toString());
    return Buffer.concat(output).toString();
  }
  await run(["login", "--api-url", apiUrl, "--token-stdin"], token + "\n");
  assert.equal(await run(["usage"]), "Builds used today: 3\nDaily build limit: disabled\nActive builds: 0\n");
  if (process.platform !== "win32") assert.equal((await stat(path.join(root, "config", "credentials.json"))).mode & 0o777, 0o600);
  const progress = await run(["build", "Fixture"]);
  assert.match(progress, /plannerAgent/);
  assert.match(progress, /Phase 1 repair 1\/3 scheduled.*ERR_MODULE_NOT_FOUND mongoose/);
  assert.doesNotMatch(progress, /duplicate/);
  assert.deepEqual(cursors, ["0", "2"]);
  status = "running";
  simulateLostLease = true;
  assert.match(await run(["resume", id]), /completed/);
  assert.equal(resumeCount, 1);
  assert.match(progress, /completed/);
  await run(["download", id, "--output", "fixture"]);
  assert.equal(await readFile(path.join(root, "fixture", "web/index.html"), "utf8"), "<h1>Fixture</h1>");
  assert.match(await run(["history"]), new RegExp(id));
  await run(["cancel", id]);

  const child = cli(["preview", id]);
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(() => child.kill());
  const browserUrl = await new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", data => {
      output += data;
      const url = output.match(/Preview: (http:\/\/\S+)\n/)?.[1];
      if (url) resolve(url);
    });
    child.once("exit", () => reject(new Error("Preview process exited before listening")));
  });
  const started = await fetch(browserUrl, { redirect: "manual" });
  assert.equal(started.status, 303);
  const cookie = started.headers.get("set-cookie").split(";")[0];
  const origin = new URL(browserUrl).origin;
  assert.equal((await fetch(origin)).status, 403);
  assert.equal(await (await fetch(origin, { headers: { cookie } })).text(), "preview home");
  assert.equal(await (await fetch(origin + "/api/notes", { headers: { cookie } })).text(), "preview api");
  child.kill("SIGTERM");
  await closed;
  await run(["logout"]);
  await assert.rejects(stat(path.join(root, "config", "credentials.json")), { code: "ENOENT" });
});

test("login defaults to production and honors environment and flag overrides", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "devforge-login-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const token = "a".repeat(43);
  const cases = [
    { target: "https://devforge-ai-iqv3.onrender.com" },
    { envUrl: "https://env.example", target: "https://env.example" },
    { envUrl: "https://env.example", flag: "https://flag.example", target: "https://flag.example" },
  ];
  for (const { target, envUrl, flag } of cases) {
    const stub = `globalThis.fetch = async url => {
      if (url !== ${JSON.stringify(target + "/auth/login")}) throw Error("Unexpected server URL");
      return Response.json({ owner: "fixture" });
    };`;
    const child = spawn(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(stub)}`, bin, "login",
      "--token-stdin", ...(flag ? ["--api-url", flag] : []),
    ], {
      env: { ...process.env, DEVFORGE_CONFIG_DIR: root, DEVFORGE_API_URL: envUrl || "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(token + "\n");
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    assert.equal(await new Promise(resolve => child.once("close", resolve)), 0, stderr);
    const saved = JSON.parse(await readFile(path.join(root, "credentials.json"), "utf8"));
    assert.equal(saved.apiUrl, target);
  }
});
