import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createClient } from "redis";

import { createApp } from "../src/api/app.js";
import { createBuildStore } from "../src/api/buildStore.js";
import { hashToken, newToken } from "../src/api/authStore.js";
import { accountAuthSettings } from "../src/api/accountAuth.js";

const redisServer = process.env.DEVFORGE_TEST_REDIS_SERVER || "redis-server";
const redisAvailable = spawnSync(redisServer, ["--version"]).status === 0;
const skip = redisAvailable && process.platform !== "win32" ? false : "Requires redis-server with Unix socket support";
const run = promisify(execFile);
const password = " tabs-and-spaces 🔒 ";
const email = "developer@example.com";
const cli = fileURLToPath(new URL("../apps/cli/src/index.js", import.meta.url));

function hasCliDependencies() {
  try {
    const resolve = createRequire(cli).resolve;
    resolve("@inquirer/prompts");
    resolve("yauzl");
    return true;
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return false;
    throw error;
  }
}

async function fixture(t, policy = {}, leaseMs = 45000) {
  const root = await mkdtemp(path.join(tmpdir(), "devforge-auth-"));
  const socket = path.join(root, "redis.sock");
  const proc = spawn(redisServer, ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700", "--save", "", "--appendonly", "no"]);
  const exited = once(proc, "exit");
  const redis = createClient({ socket: { path: socket, reconnectStrategy: false } });
  redis.on("error", () => {});
  t.after(async () => {
    if (redis.isOpen) await redis.disconnect();
    proc.kill();
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", chunk => {
      if (chunk.toString().includes("ready to accept connections")) resolve();
    });
    proc.once("error", reject);
    proc.once("exit", code => reject(new Error(`Redis quit with code ${code}`)));
  });
  await redis.connect();
  return { redis, root, store: createBuildStore(redis, leaseMs, policy) };
}

async function api(t, store, settings = {}) {
  const server = createApp({ store, service: {}, projects: {}, onError: message => t.diagnostic(message), ...settings })
    .listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = (route, { body, token, headers = {}, method = body ? "POST" : "GET" } = {}) => fetch(url + route, {
    method, signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && JSON.stringify(body),
  });
  return { url, request };
}

test("Redis accounts normalize emails, persist sessions, enforce expiry and revoke access", { skip, timeout: 15000 }, async t => {
  const { redis, root, store } = await fixture(t);
  const { url, request } = await api(t, store, { authSettings: { ...accountAuthSettings(), registrations: 10 } });
  const register = body => request("/auth/register", { body });
  const login = body => request("/auth/login", { body });

  assert.equal((await register({ email: "not an address", password })).status, 400);
  assert.equal((await register({ email: "foo..bar@example.com", password })).status, 400);
  assert.equal((await register({ email, password: "too few" })).status, 400);
  const answers = await Promise.all([register({ email: " Developer@Example.Com ", password }), register({ email, password })]);
  assert.deepEqual(answers.map(r => r.status).sort(), [201, 409]);
  const { owner, token } = await answers.find(r => r.status === 201).json();
  assert.match(token, /^[\w-]{43}$/);
  const account = await store.accountForEmail(email);
  assert.equal(account.owner, owner);
  assert.match(account.passwordHash, /^\$argon2id\$/);
  assert.ok(Date.parse(account.createdAt));
  assert.ok(Date.parse(account.lastActivity));
  assert.equal(await redis.get(`devforge:api:v1:token:${token}`), null);
  assert.equal(await redis.get(`devforge:api:v1:token:${hashToken(token)}`), `${owner}:0`);
  assert.deepEqual(await (await request("/auth/me", { token })).json(), {
    owner, email, emailVerified: false, accountStatus: "active",
  });
  assert.equal((await login({ email, password: password.trim() })).status, 401);
  assert.equal((await login({ email: "missing@example.com", password })).status, 401);
  const authenticated = await login({ email: email.toUpperCase(), password });
  assert.equal(authenticated.status, 200);
  const { token: second } = await authenticated.json();
  assert.notEqual(second, token);

  const cliAvailable = hasCliDependencies();
  await t.test("sessions persist across CLI processes and CLI logout revokes them", {
    skip: !cliAvailable && "Install CLI dependencies with npm ci --prefix apps/cli",
  }, async () => {
    const home = path.join(root, "cli");
    const options = { env: { ...process.env, DEVFORGE_CONFIG_DIR: home } };
    const config = new URL("../apps/cli/src/config.js", import.meta.url);
    await run(process.execPath, ["--input-type=module", "-e",
      `import { saveCredentials } from ${JSON.stringify(config.href)};
       await saveCredentials(process.argv[1], process.argv[2], true)`, url, second], options);
    assert.doesNotMatch(await readFile(path.join(home, "credentials.json"), "utf8"), /tabs-and-spaces/);
    const whoami = await run(process.execPath, [cli, "whoami"], options);
    assert.match(whoami.stdout, /Email: developer@example\.com\nAccount status: Active\nSession status: Authenticated/);
    const usage = await run(process.execPath, [cli, "usage"], options);
    assert.match(usage.stdout, /Builds used today: 0\/2\nRemaining builds: 2\nActive builds: 0/);
    await run(process.execPath, [cli, "logout"], options);
    await assert.rejects(readFile(path.join(home, "credentials.json")), { code: "ENOENT" });
  });
  if (!cliAvailable) assert.equal((await request("/auth/logout", { method: "POST", token: second })).status, 204);
  assert.equal((await request("/auth/session", { token: second })).status, 401);

  const manual = newToken();
  await store.issueToken(hashToken(manual), "legacy-owner");
  assert.deepEqual(await (await request("/auth/login", { body: {}, token: manual })).json(), { owner: "legacy-owner" });
  assert.deepEqual(await (await request("/auth/me", { token: manual })).json(), { owner: "legacy-owner" });

  assert.equal(await store.manageAccount(email, "suspend"), true);
  assert.equal((await request("/auth/session", { token })).status, 401);
  assert.equal((await login({ email, password })).status, 401);
  await store.manageAccount(email, "activate");
  assert.equal((await request("/auth/session", { token })).status, 401);
  const { token: active } = await (await login({ email, password })).json();
  assert.equal((await request("/auth/session", { token: active })).status, 200);
  await store.manageAccount(email, "revoke-sessions");
  assert.equal((await request("/auth/session", { token: active })).status, 401);
  const expiring = await store.issueSession(await store.accountForEmail(email), 1);
  await delay(1100);
  assert.equal((await request("/auth/session", { token: expiring.token })).status, 401);
  await store.revokeToken(hashToken(manual));
  assert.equal((await request("/auth/session", { token: manual })).status, 401);
});

test("auth IP limits handle concurrent requests and respect the HTTPS proxy boundary", { skip, timeout: 10000 }, async t => {
  const { store } = await fixture(t);
  const { request } = await api(t, store, { requireHttps: true, trustProxyHops: 1 });
  const headers = { "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.1" };
  const register = number => request("/auth/register", {
    body: { email: `user${number}@example.com`, password },
    headers: { ...headers, "x-forwarded-for": `198.51.100.${number}, 192.0.2.1` },
  });
  assert.equal((await request("/auth/register", { body: { email, password } })).status, 403);
  const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => register(i)));
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 201, 201, 429, 429, 429]);
  assert.ok(Number(responses.find(r => r.status === 429).headers.get("retry-after")) > 0);
  const otherHeaders = { ...headers, "x-forwarded-for": "192.0.2.2" };
  assert.equal((await request("/auth/register", { body: { email, password }, headers: otherHeaders })).status, 201);

  for (let i = 0; i < 6; i++) {
    assert.equal((await request("/auth/login", { body: { email, password }, headers })).status, 200);
  }
  const failures = await Promise.all(Array.from({ length: 8 }, () =>
    request("/auth/login", { body: { email, password: "wrong password" }, headers })));
  assert.deepEqual(failures.map(r => r.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  assert.equal((await request("/auth/login", { body: { email, password }, headers })).status, 429);
  assert.equal((await request("/auth/login", { body: { email, password }, headers: otherHeaders })).status, 200);

  const direct = await api(t, store, { requireHttps: true });
  assert.equal((await direct.request("/auth/login", { body: { email, password }, headers })).status, 403);
});

test("Redis atomically enforces per-owner, global, model and sandbox quotas", { skip, timeout: 10000 }, async t => {
  const { store } = await fixture(t, {
    globalDaily: 4, globalLlmTokens: 2000, llmTokens: 1600,
    sandboxReservationMs: 300, sandboxBudgetMs: 1000, sandboxPerBuildMs: 800,
  }, 800);
  const make = (owner, id) => ({ owner, id, status: "queued" });
  const first = make("legacy", "first");
  const second = make("legacy", "second");
  const other = make("another", "other");
  const competing = await Promise.allSettled([store.admit(first, first.id, true), store.admit(second, second.id, true)]);
  const running = competing[0].status === "fulfilled" ? first : second;
  const pending = running === first ? second : first;
  assert.equal(competing.filter(r => r.status === "fulfilled").length, 1);
  assert.match(competing.find(r => r.status === "rejected").reason.message, /maximum number of active builds/);
  assert.equal(await store.admit(other, other.id, true), true);
  await assert.rejects(store.admit(make("third", "blocked"), "blocked", true), /All build slots/);

  const reservation = await store.reserveTokens(running.id, running.id, 400, 1000, running.owner);
  assert.equal(reservation.maxOutputTokens, 600);
  await assert.rejects(store.reserveTokens(other.id, other.id, 200, 1000, other.owner), /LLM_TOKEN_LIMIT/);
  await assert.rejects(store.reserveTokens(running.id, running.id, 1, 1000, running.owner), /LLM_TOKEN_LIMIT/);
  await store.settleTokens(running.id, running.id, 600, reservation.day, running.owner);
  assert.equal((await store.reserveTokens(other.id, other.id, 200, 800, other.owner)).maxOutputTokens, 400);

  await store.reserveSandbox(running.id, running.id, 750, running.owner);
  await assert.rejects(store.reserveSandbox(running.id, running.id, 100, running.owner), /runtime budget/);
  await assert.rejects(store.reserveSandbox(other.id, other.id, 300, other.owner), /daily sandbox budget/);
  assert.deepEqual(await store.usage(running.owner), {
    buildsUsedToday: 1, dailyBuildLimit: 2, remainingBuilds: 1, activeBuilds: 1,
    totalBuilds: 1, llmTokens: 1000, sandboxReservedMs: 750,
  });
  await store.release(running.id, running.id, running.owner);
  assert.equal((await store.usage(running.owner)).activeBuilds, 0);
  await delay(900);
  assert.equal((await store.usage(other.owner)).activeBuilds, 0);

  // Use a higher resource budget to isolate daily build admission from token and sandbox exhaustion.
  const next = (await fixture(t, { globalDaily: 3 })).store;
  for (const build of [running, pending]) {
    assert.equal(await next.admit(build, build.id, true), true);
    await next.release(build.id, build.id, build.owner);
  }
  await assert.rejects(next.admit(make(running.owner, "daily"), "daily", true), /Your daily build limit/);
  assert.equal(await next.admit(other, other.id, true), true);
  await next.release(other.id, other.id, other.owner);
  await assert.rejects(next.admit(make("third", "global"), "global", true), /global daily build limit/);
  assert.equal(await next.admit(other, "resume", false), true);
  assert.equal((await next.usage(other.owner)).buildsUsedToday, 1);
});

test("testing mode bypasses model token quotas and retains usage for re-enabling them", { skip, timeout: 10000 }, async t => {
  const policy = { llmTokens: 1200, globalLlmTokens: 1500, llmTokenLimitsEnabled: false };
  const { redis, store } = await fixture(t, policy);
  const first = { owner: "tester", id: "first", status: "queued" };
  assert.equal(await store.admit(first, first.id, true), true);
  const reservation = await store.reserveTokens(first.id, first.id, 1400, 300, first.owner);
  assert.equal(reservation.maxOutputTokens, 300);
  await store.settleTokens(first.id, first.id, 100, reservation.day, first.owner);
  assert.equal((await store.usage(first.owner)).llmTokens, 1900);

  const second = { owner: "other", id: "second", status: "queued" };
  const enforced = createBuildStore(redis, 45000, { ...policy, llmTokenLimitsEnabled: true });
  await assert.rejects(enforced.admit(second, second.id, true), /global daily model token budget/);
  assert.equal(await store.admit(second, second.id, true), true);
});

test("disabled daily build quotas still track usage and allow consecutive builds", { skip, timeout: 10000 }, async t => {
  const policy = { daily: 1, globalDaily: 1, dailyBuildLimitsEnabled: false };
  const { redis, store } = await fixture(t, policy);
  for (const id of ["first", "second"]) {
    assert.equal(await store.admit({ owner: "tester", id, status: "queued" }, id, true), true);
    await store.release(id, id, "tester");
  }
  const usage = await store.usage("tester");
  assert.equal(usage.buildsUsedToday, 2);
  assert.equal(usage.dailyBuildLimit, null);
  assert.equal(usage.remainingBuilds, null);

  const enforced = createBuildStore(redis, 45000, { ...policy, dailyBuildLimitsEnabled: true });
  for (const [owner, message] of [["tester", /Your daily build limit/], ["other", /global daily build limit/]]) {
    await assert.rejects(enforced.admit({ owner, id: "third", status: "queued" }, "third", true), message);
  }
});
