import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { FileNotFoundError, Sandbox } from "e2b";
import { describeBuildError } from "../src/api/buildDiagnostics.js";
import { setupSandboxNode } from "../src/nodes/setupSandbox.js";
import { sandboxHealthCheckNode, sandboxHealthRouter } from "../src/nodes/sandboxHealthCheck.js";
import { phaseVerificationNode } from "../src/nodes/phaseVerification.js";
import { withAgentContext } from "../src/utils/agentLog.js";
import { RedisCheckpointer } from "../src/utils/redisCheckpointer.js";
import {
  createSandbox, destroySandbox, executeCommand, getSandboxInfo, readFile,
  reconnectSandbox, verifyPreview, writeFile,
} from "../src/utils/e2bSandbox.js";

function mockRedis() {
  const hashes = new Map();
  const sets = new Map();
  const hash = key => {
    if (!hashes.has(key)) hashes.set(key, new Map());
    return hashes.get(key);
  };
  return {
    async hSet(key, fields) {
      for (const [field, value] of Object.entries(fields)) hash(key).set(field, value);
    },
    async hGet(key, field) { return hash(key).get(field) ?? null; },
    async hGetAll(key) { return Object.fromEntries(hash(key)); },
    async sMembers(key) { return [...(sets.get(key) || [])]; },
    async del(keys) { for (const key of keys) { hashes.delete(key); sets.delete(key); } },
    multi() {
      const operations = [];
      return {
        sAdd(key, value) {
          operations.push(() => {
            if (!sets.has(key)) sets.set(key, new Set());
            sets.get(key).add(value);
          });
        },
        hSet(key, field, value) { operations.push(() => hash(key).set(field, value)); },
        hSetNX(key, field, value) {
          operations.push(() => { if (!hash(key).has(field)) hash(key).set(field, value); });
        },
        async exec() { operations.forEach(operation => operation()); },
      };
    },
  };
}

test("Redis saver reloads an interrupted graph in a new saver instance", async () => {
  const redis = mockRedis();
  const annotation = Annotation.Root({ count: Annotation() });
  const compile = () => new StateGraph(annotation)
    .addNode("increment", state => ({ count: state.count + 1 }))
    .addEdge(START, "increment")
    .addEdge("increment", END)
    .compile({ checkpointer: new RedisCheckpointer(redis), interruptBefore: ["increment"] });

  const first = { configurable: { thread_id: "first" } };
  const second = { configurable: { thread_id: "second" } };
  await compile().invoke({ count: 10 }, first);
  await compile().invoke({ count: 20 }, second);
  assert.deepEqual((await compile().getState(first)).next, ["increment"]);
  assert.equal((await compile().invoke(null, first)).count, 11);
  assert.equal((await compile().getState(second)).values.count, 20);

  const saver = new RedisCheckpointer(redis);
  const history = [];
  for await (const tuple of saver.list(first, { limit: 2 })) history.push(tuple);
  assert.equal(history.length, 2);
  assert.equal(history[0].parentConfig.configurable.checkpoint_id, history[1].checkpoint.id);
  await saver.deleteThread("first");
  assert.equal(await saver.getTuple(first), undefined);
  assert.ok(await saver.getTuple(second));
});

test("E2B verifies frontend-only and two-service previews and enforces workspace paths", async t => {
  const env = { SANDBOX_PROVIDER: "e2b", E2B_API_KEY: "test-key", E2B_PUBLIC_PREVIEWS: "false" };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const files = new Map();
  const commands = [];
  let failModuleCheck = false;
  const client = {
    sandboxId: "mock-sandbox",
    getHost(port) { return `${port}-mock-sandbox.e2b.test`; },
    async getInfo() { return { startedAt: new Date(), endAt: new Date(Date.now() + 30000), state: "running" }; },
    files: {
      async write(file, content) { files.set(file, content); },
      async read(file, options) {
        if (!files.has(file)) throw new FileNotFoundError("missing");
        const value = files.get(file);
        return options?.format === "stream"
          ? new Response(value).body
          : value;
      },
    },
    commands: {
      async run(command, options) {
        const wrapped = command.match(/^timeout --kill-after=2s [\d.]+s bash -lc '(.*)'$/s);
        if (wrapped) command = wrapped[1].replaceAll("'\\''", "'");
        commands.push(command);
        if (command.startsWith("realpath")) {
          const file = command.split("'")[1];
          options.onStdout(path.posix.normalize(file) + "\n");
        }
        if (command === "echo hello") options.onStdout("hello\n");
        if (failModuleCheck && command.includes('await import("./backend/src/config/db.js")')) {
          options.onStderr("Error [ERR_MODULE_NOT_FOUND]: module output\n");
          return { exitCode: 1 };
        }
        if (command.startsWith("mongosh")) {
          options.onStderr("bash: mongosh: command not found\n");
          throw Object.assign(new Error(`MongoDB probe failed using ${env.E2B_API_KEY}`), { exitCode: 127 });
        }
        return { exitCode: 0, async kill() {} };
      },
    },
    async kill() {},
  };
  const create = t.mock.method(Sandbox, "create", async () => client);
  t.mock.method(Sandbox, "connect", async () => client);
  const id = await createSandbox({ frontend: { dependencies: { vite: "test" } } }, null, "thread");
  assert.equal(create.mock.calls[0].arguments[0].idempotencyKey, "thread");
  assert.equal(create.mock.calls[0].arguments[0].network.allowPublicTraffic, false);
  assert.equal(await readFile(id, "backend/package.json"), null);
  await writeFile(id, "frontend/src/main.js", "export default 1");
  assert.equal(await readFile(id, "frontend/src/main.js"), "export default 1");
  await assert.rejects(writeFile(id, "../outside", "x"), /workspace-relative/);
  assert.equal((await executeCommand(id, "echo hello")).stdout, "hello\n");
  assert.deepEqual(await verifyPreview(id), { urls: { frontend: null }, public: false });
  assert.ok(commands.some(command => command.startsWith("npm run dev")));
  assert.ok(!commands.includes("npm start"));
  assert.equal(await reconnectSandbox(id), true);
  await writeFile(id, "backend/package.json", JSON.stringify({ scripts: { start: "node src/index.js" } }));
  assert.deepEqual(await verifyPreview(id), {
    urls: { backend: null, frontend: null },
    public: false,
  });
  assert.ok(commands.includes("npm start"));
  await t.test("phase verification loads saved ES-module checks and reports failures safely", async () => {
    const state = { sandboxId: id, currentTask: { phase: {
      phaseNumber: 1, verificationCommand: `node -e 'require("./backend/src/config/db.js")'`,
    } } };
    assert.equal((await phaseVerificationNode(state)).error, null);
    assert.ok(commands.includes(`node --input-type=module -e 'await import("./backend/src/config/db.js")'`));

    const diagnostics = [];
    failModuleCheck = true;
    const failure = await withAgentContext({
      onDiagnostic: (_level, event, details) => diagnostics.push({ event, ...details }),
    }, () => phaseVerificationNode(state));
    assert.match(failure.error, /Verification command exited 1/);
    assert.deepEqual(diagnostics, [{
      event: "phase_verification_failed", node: "phaseVerification", phaseNumber: 1,
      missingFiles: 0, exitCode: 1, commandError: "ERR_MODULE_NOT_FOUND",
    }]);
  });
  assert.equal(getSandboxInfo(id).provider, "e2b");
  await destroySandbox(id);
  assert.equal(getSandboxInfo(id), undefined);

  await t.test("a failed MongoDB probe records the original stack before the health check skips", async () => {
    const diagnostics = [];
    await withAgentContext({ onDiagnostic: (_level, event, { error, ...details }) => {
      diagnostics.push({ event, ...details, error: error && describeBuildError(error) });
    } }, async () => {
      const state = await setupSandboxNode({ blueprint: {
        dependencies: { backend: {} }, dbSchema: { databaseType: "mongodb", tables: [{}] },
      } }, { configurable: { thread_id: "mongo-build" } });
      const health = await sandboxHealthCheckNode(state);
      assert.equal(sandboxHealthRouter(health), "__end__");
      assert.match(health.error, /MongoDB builds require an E2B template/);
    });
    assert.deepEqual(diagnostics.map(({ event, status }) => status ?? event), [
      "provisioned", "sandbox_command_failed", "failed", "skipped",
    ]);
    const probe = diagnostics[1];
    assert.equal(probe.reason, "mongosh_missing");
    assert.equal(probe.exitCode, 127);
    assert.match(probe.error.message, /MongoDB probe failed/);
    assert.match(probe.error.stack, /test\/cloud\.test\.js/);
    assert.ok(!JSON.stringify(diagnostics).includes(env.E2B_API_KEY));
  });
});
