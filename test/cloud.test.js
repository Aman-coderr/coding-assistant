import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile as writeLocalFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Annotation, MemorySaver, StateGraph, START, END } from "@langchain/langgraph";
import { FileNotFoundError, Sandbox } from "e2b";
import { createAgentRunner } from "../src/agentRunner.js";
import { describeBuildError } from "../src/api/buildDiagnostics.js";
import { coderAgentNode } from "../src/agents/coderAgent.js";
import { executorAgentNode } from "../src/agents/executorAgent.js";
import { buildGraph } from "../src/config/graph.js";
import { AgentState } from "../src/config/state.js";
import { setupSandboxNode } from "../src/nodes/setupSandbox.js";
import { sandboxHealthCheckNode, sandboxHealthRouter } from "../src/nodes/sandboxHealthCheck.js";
import { phaseVerificationNode } from "../src/nodes/phaseVerification.js";
import { withAgentContext } from "../src/utils/agentLog.js";
import { initGemini } from "../src/utils/gemini.js";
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
  let phaseCommand;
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
        if (command.startsWith("find -P .")) {
          options.onStdout([...files.keys()].map(file => `.${file.slice("/app".length)}\0`).join(""));
        }
        const phaseResult = phaseCommand?.(command, options);
        if (phaseResult) {
          if (phaseResult.stdout) options.onStdout(phaseResult.stdout);
          if (phaseResult.stderr) options.onStderr(phaseResult.stderr);
          return { exitCode: phaseResult.exitCode };
        }
        if (command === "echo hello") options.onStdout("hello\n");
        if (failModuleCheck && command.includes('await import("./backend/src/config/db.js")')) {
          options.onStderr("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'mongoose' imported from /app/backend/src/config/db.js\n");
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
  await t.test("executor loads valid modules and streams sanitized verification failures", async subtest => {
    const root = await mkdtemp(path.join(tmpdir(), "devforge-import-"));
    subtest.after(() => rm(root, { recursive: true, force: true }));
    subtest.after(() => { phaseCommand = undefined; });
    const file = "backend/src/validate.js";
    await mkdir(path.join(root, "backend/src"), { recursive: true });
    await writeLocalFile(path.join(root, "backend/package.json"), '{"type":"module"}');
    phaseCommand = command => {
      if (!command.startsWith("node --check ") && !command.startsWith("cd /app/backend && node ")) return;
      const stderr = path.join(root, "stderr.log");
      const fd = openSync(stderr, "w");
      try {
        const result = spawnSync("sh", ["-c", command.replaceAll("/app/", `${root}/`)], { stdio: ["ignore", "ignore", fd] });
        if (result.error) throw result.error;
        return { exitCode: result.status, stderr: readFileSync(stderr, "utf8") };
      } finally {
        closeSync(fd);
      }
    };

    const graph = new StateGraph(AgentState)
      .addNode("fixture", () => ({
        sandboxId: id,
        currentTask: { taskId: "middleware-1", filesToCreate: [file] },
        coderOutput: { files: [{ path: file }] },
      }))
      .addNode("executorAgent", executorAgentNode)
      .addEdge(START, "fixture")
      .addEdge("fixture", "executorAgent")
      .addEdge("executorAgent", END)
      .compile({ checkpointer: new MemorySaver() });
    const runner = createAgentRunner(graph);
    async function runImport(threadId, code) {
      await writeFile(id, file, code);
      await writeLocalFile(path.join(root, file), code);
      const events = [];
      const diagnostics = [];
      const { state } = await runner.run({
        threadId, requirement: "Build a fixture", tokenBudget: 2,
        onEvent: event => events.push(event),
        onDiagnostic: (_level, event, details) => diagnostics.push({ event, ...details }),
      });
      return { execution: state.executionResult, events, diagnostics };
    }

    const valid = await runImport("valid-runtime-import", "export const valid = true;");
    assert.equal(valid.execution.result, "pass", valid.execution.errors);
    assert.match(valid.execution.output, /imports successfully/);
    assert.ok(!valid.events.some(event => event.type === "task_failed"));

    const runtime = await runImport("failing-runtime-import", 'throw new Error("fixture runtime failure. token=fixture-private-value");');
    assert.equal(runtime.execution.result, "fail");
    const failure = runtime.events.find(event => event.type === "task_failed");
    assert.match(failure.message, /Runtime import for backend\/src\/validate.js exited 1.*fixture runtime failure/);
    assert.match(failure.message, /\[redacted credential\]/);
    assert.doesNotMatch(JSON.stringify(runtime), /fixture-private-value|agentLog is not defined/);
    assert.ok(runtime.diagnostics.some(entry => entry.event === "task_verification_failed" && entry.message === failure.message));

    const syntax = await runImport("failing-syntax-check", "export const = 1;");
    assert.equal(syntax.execution.result, "fail");
    assert.match(syntax.events.find(event => event.type === "task_failed").message, /Syntax check.*SyntaxError/);
  });

  await t.test("rewriting the backend manifest preserves the blueprint dependencies", async subtest => {
    const task = { taskId: "setup-1", filesToCreate: ["backend/package.json"] };
    const dependencies = { mongoose: "^8.0.0", express: "^4.0.0" };
    const manifest = {
      type: "module", dependencies: { express: "^5.0.0", cors: "^2.8.5" }, scripts: { start: "node src/index.js" },
    };
    const gemini = initGemini("test-key");
    const generate = subtest.mock.method(gemini.models, "generateContent", async () => ({
      text: JSON.stringify({ files: [{ path: task.filesToCreate[0], content: JSON.stringify(manifest) }] }),
    }));
    const result = await coderAgentNode({
      sandboxId: id, currentTask: task, contextPackage: { task },
      blueprint: { dependencies: { backend: { dependencies, devDependencies: { nodemon: "^3.0.0" } } } },
    });
    assert.deepEqual(result.coderOutput.writeErrors, []);
    assert.match(generate.mock.calls[0].arguments[0].contents, /"mongoose": "\^8\.0\.0"/);
    assert.deepEqual(JSON.parse(await readFile(id, task.filesToCreate[0])), {
      ...manifest,
      dependencies: { ...dependencies, ...manifest.dependencies },
      devDependencies: { nodemon: "^3.0.0" },
    });
  });
  await t.test("phase verification loads saved ES-module checks and reports failures safely", async () => {
    const state = {
      sandboxId: id,
      blueprint: { dependencies: { backend: { dependencies: { mongoose: "^8.0.0" } } } },
      currentTask: { phase: { phaseNumber: 1, verificationCommand: `node -e 'require("./backend/src/config/db.js")'` } },
    };
    assert.equal((await phaseVerificationNode(state)).error, null);
    assert.ok(commands.includes(`node --input-type=module -e 'await import("./backend/src/config/db.js")'`));

    const diagnostics = [];
    failModuleCheck = true;
    const failure = await withAgentContext({
      onDiagnostic: (_level, event, details) => diagnostics.push({ event, ...details }),
    }, () => phaseVerificationNode(state));
    assert.equal(failure.error, null);
    assert.equal(failure.phaseRepair.status, "pending");
    assert.equal(failure.phaseRepair.failure.exitCode, 1);
    assert.match(failure.phaseRepair.failure.stderr, /Cannot find package 'mongoose'/);
    const [verification, repairStarted] = diagnostics;
    assert.equal(verification.event, "phase_verification_failed");
    assert.equal(verification.commandError, "ERR_MODULE_NOT_FOUND");
    assert.equal(verification.missingPackage, "mongoose");
    assert.match(verification.rootError, /Cannot find package 'mongoose'/);
    assert.equal(repairStarted.event, "phase_repair_started");
    assert.equal(repairStarted.errorFingerprint, verification.errorFingerprint);
  });

  const dbFile = "backend/src/config/db.js";
  const errorLine = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'mongoose' imported from /app/" + dbFile;
  const diagnosticTail = "Full stack context\n".repeat(500) + "\x1b[31mAuthorization: Bearer fixture-secret-value\x1b[0m\nend of stderr";
  const phaseOne = {
    phaseNumber: 1, phaseName: "Setup", verificationCommand: "verify-phase-one",
    tasks: [{ taskId: "setup-db", filesToCreate: [dbFile] }],
  };
  const phaseTwo = {
    phaseNumber: 2, phaseName: "Routes", verificationCommand: "verify-phase-two",
    tasks: [{ taskId: "setup-routes", filesToCreate: ["backend/src/routes.js"] }],
  };

  async function runPhaseBuild(threadId, phases, tokenBudget = 2) {
    const graph = buildGraph();
    const config = { configurable: { thread_id: threadId } };
    const events = [];
    const backups = [];
    const diagnostics = [];
    await graph.updateState(config, {
      userRequirement: "Build a fixture", sandboxId: id, sandboxMetadata: { provider: "e2b" }, sandboxHealthy: true,
      tokenBudget,
      taskQueue: { phases },
      taskStatuses: Object.fromEntries(phases.flatMap(phase => phase.tasks.map(task => [task.taskId, "done"]))),
      workspaceBackup: { key: "task-backup" },
      lastSnapshotTag: "last-task",
      blueprint: { dependencies: { backend: { dependencies: { mongoose: "^8.0.0" } } } },
    }, "sandboxHealthCheck");
    const { state } = await createAgentRunner(graph).run({
      threadId, onEvent: event => events.push(event),
      onDiagnostic: (_level, event, details) => diagnostics.push({ event, ...details }),
      resources: {
        reserveTokens: async () => ({ maxOutputTokens: 8192 }),
        backup: async (_sandbox, tag) => {
          backups.push(tag);
          return { key: "repaired-phase-backup" };
        },
      },
    });
    return { state, events, backups, graph, config, diagnostics };
  }

  function mockModel(subtest, respond) {
    const model = initGemini("test-key").models;
    subtest.mock.method(model, "countTokens", async () => ({ totalTokens: 100 }));
    return subtest.mock.method(model, "generateContent", async ({ contents }) => ({
      text: JSON.stringify(respond(contents)),
    }));
  }

  await writeFile(id, dbFile, "export const db = 1;\n");
  await writeFile(id, "backend/src/routes.js", "export const routes = 1;\n");

  await t.test("installs the missing dependency, reverifies, checkpoints, and advances", async subtest => {
    let installed = false;
    const verification = [];
    phaseCommand = command => {
      if (command.includes("npm install --ignore-scripts")) {
        assert.match(command, /^cd \/app\/backend && .* --no-save -- 'mongoose@\^8\.0\.0'$/);
        installed = true;
        return { exitCode: 0 };
      }
      if (command === "verify-phase-one") {
        verification.push(1);
        return installed ? { exitCode: 0 } : { exitCode: 1, stderr: errorLine };
      }
      if (command === "verify-phase-two") {
        verification.push(2);
        assert.equal(installed, true);
        return { exitCode: 0 };
      }
    };
    const model = mockModel(subtest, prompt => {
      assert.match(prompt, /Extract these patterns/);
      return {};
    });
    const { state, events, backups, graph, config } = await runPhaseBuild("successful-phase-repair", [phaseOne, phaseTwo]);
    assert.deepEqual(verification, [1, 1, 2]);
    assert.equal(state.error, null);
    assert.equal(state.sandboxId, id);
    assert.equal(state.taskStatuses["setup-db"], "done");
    assert.equal(state.taskStatuses["phase-1-verified"], "done");
    assert.equal(state.taskStatuses["phase-2-verified"], "done");
    assert.equal(state.currentPhase, "done");
    assert.equal(state.phaseRepair, null);
    assert.deepEqual(model.mock.calls.map(call => call.arguments[0].contents.includes("Extract these patterns")), [true, true]);
    assert.equal(backups.length, 1);
    assert.equal(state.lastSnapshotTag, backups[0]);
    assert.equal(state.workspaceBackup.key, "repaired-phase-backup");
    assert.deepEqual(events.filter(event => event.type === "phase_repair").map(event => event.status), ["pending", "applied", "verified"]);
    const history = [];
    for await (const saved of graph.getStateHistory(config)) history.push(saved);
    assert.ok(history.some(saved => saved.next.includes("debuggerAgent") && saved.values.phaseRepair.attempts === 1));
  });

  await t.test("stops when the same missing dependency recurs with no workspace progress", async subtest => {
    let checks = 0;
    let installs = 0;
    phaseCommand = command => {
      if (command.includes("npm install --ignore-scripts")) {
        installs++;
        return { exitCode: 0 };
      }
      if (command === "verify-phase-one") {
        checks++;
        return { exitCode: 1, stderr: `${errorLine}\n    at load (/app/${dbFile}:${checks}:1)` };
      }
    };
    const model = mockModel(subtest, () => ({}));
    const { state, events } = await runPhaseBuild("repeated-phase-failure", [phaseOne, phaseTwo]);
    assert.equal(checks, 2);
    assert.equal(installs, 1);
    assert.equal(model.mock.calls.length, 0);
    assert.equal(state.phaseRepair.attempts, 1);
    assert.equal(state.taskStatuses["setup-db"], "done");
    assert.equal(state.taskStatuses["phase-1-verified"], "failed");
    assert.equal(state.taskStatuses["phase-2-verified"], undefined);
    assert.equal(state.lastSnapshotTag, "last-task");
    assert.match(state.error, /Cannot find package 'mongoose'.*same failure recurred without progress/);
    assert.equal(events.filter(event => event.type === "phase_repair").at(-1).status, "failed");
  });

  const vitePhase = {
    phaseNumber: 4, phaseName: "Frontend", verificationCommand: "cd frontend && npm run build",
    tasks: [{ taskId: "frontend-1", filesToCreate: ["frontend/src/main.jsx"] }],
  };
  const viteStdout = "\n> todo@1.0.0 build\n> vite build\n\nvite v5.4.21 building for production...\n";
  await writeFile(id, "frontend/src/main.jsx", 'createRoot(document.getElementById("root")).render(<App />);');

  await t.test("creates the omitted Vite HTML entry and reverifies in the same workspace", async subtest => {
    let checks = 0;
    phaseCommand = (command, options) => {
      if (command !== vitePhase.verificationCommand) return;
      assert.equal(options.cwd, "/app");
      checks++;
      if (files.has("/app/frontend/index.html")) return { exitCode: 0 };
      return {
        exitCode: 1, stdout: viteStdout + "✓ 0 modules transformed.\n",
        stderr: 'x Build failed in 8ms\nerror during build:\nCould not resolve entry module "index.html".\n',
      };
    };
    const model = mockModel(subtest, prompt => {
      assert.match(prompt, /Extract these patterns/);
      return {};
    });
    const { state, diagnostics } = await runPhaseBuild("vite-entry-recovery", [vitePhase]);
    assert.equal(checks, 2);
    assert.equal(state.error, null);
    assert.equal(state.taskStatuses["phase-4-verified"], "done");
    assert.equal(model.mock.calls.length, 1);
    assert.match(files.get("/app/frontend/index.html"), /id="root".*src="\/src\/main.jsx"/s);
    const before = diagnostics.find(entry => entry.event === "phase_repair_started");
    const applied = diagnostics.find(entry => entry.event === "phase_repair_applied");
    const after = diagnostics.find(entry => entry.event === "phase_repair_verification");
    assert.equal(before.rootError, 'Could not resolve entry module "index.html".');
    assert.deepEqual(applied.modifiedFiles, ["frontend/index.html"]);
    assert.equal(applied.action, "create_vite_entry");
    assert.equal(after.errorFingerprint, before.errorFingerprint);
    assert.equal(after.result, "passed");
    assert.equal(after.cwd, "/app");
  });

  await t.test("distinguishes root errors in stdout behind identical stderr summaries and ignores timing noise", async subtest => {
    let checks = 0;
    phaseCommand = command => {
      if (command !== vitePhase.verificationCommand) return;
      checks++;
      return {
        exitCode: 1,
        stderr: `x Build failed in ${checks === 3 ? 11 : 8}ms\nerror during build:\n`,
        stdout: viteStdout + (checks === 1
          ? 'src/main.jsx (1:5): "TaskForm" is not exported by "src/Form.jsx".'
          : 'src/main.jsx (1:7): Could not resolve "./Dashboard.jsx".'),
      };
    };
    const model = mockModel(subtest, prompt => {
      assert.match(prompt, /"path": "frontend\/package.json"/);
      assert.match(prompt, /x Build failed in 8ms/);
      assert.match(prompt, /not exported|Could not resolve/);
      if (prompt.includes("OUTPUT FORMAT")) return { affectedFiles: ["frontend/src/main.jsx"], fix: "Inspect imports." };
      return { files: [] };
    });
    const { state, diagnostics } = await runPhaseBuild("vite-fingerprint", [vitePhase]);
    assert.equal(checks, 3);
    assert.equal(model.mock.calls.length, 4);
    assert.equal(state.phaseRepair.attempts, 2);
    assert.match(state.error, /Could not resolve.*Dashboard.jsx.*same failure recurred/);
    const errors = diagnostics.filter(entry => entry.event === "phase_verification_failed");
    assert.notEqual(errors[0].errorFingerprint, errors[1].errorFingerprint);
    assert.equal(errors[1].errorFingerprint, errors[2].errorFingerprint);
    assert.deepEqual(errors[1].affectedFiles, ["frontend/src/main.jsx"]);
  });

  await t.test("installs changed manifest dependencies before checking the phase again", async subtest => {
    const original = JSON.parse(files.get("/app/frontend/package.json"));
    subtest.after(() => writeFile(id, "frontend/package.json", JSON.stringify(original)));
    const sequence = [];
    phaseCommand = command => {
      if (command === vitePhase.verificationCommand) {
        sequence.push("verify");
        return sequence.includes("install") ? { exitCode: 0 }
          : { exitCode: 1, stderr: 'npm error Missing script: "build"\n' };
      }
      if (command.startsWith("cd /app/frontend && npm install --ignore-scripts --include=dev")) {
        sequence.push("install");
        assert.equal(JSON.parse(files.get("/app/frontend/package.json")).dependencies.fixture, "1.0.0");
        return { exitCode: 0 };
      }
    };
    mockModel(subtest, prompt => {
      if (prompt.includes("OUTPUT FORMAT")) return { affectedFiles: ["frontend/package.json"], fix: "Fix the manifest." };
      if (prompt.includes("Extract these patterns")) return {};
      return { files: [{
        path: "frontend/package.json",
        content: JSON.stringify({ ...original, scripts: { ...original.scripts, build: "vite build" }, dependencies: {
          ...original.dependencies, fixture: "1.0.0",
        } }),
      }] };
    });
    const { state, diagnostics } = await runPhaseBuild("phase-manifest-install", [vitePhase]);
    assert.equal(state.error, null);
    assert.deepEqual(sequence, ["verify", "install", "verify"]);
    assert.deepEqual(diagnostics.find(entry => entry.event === "phase_repair_applied").modifiedFiles, ["frontend/package.json"]);
    assert.equal(diagnostics.find(entry => entry.event === "phase_repair_dependencies").exitCode, 0);
  });

  await t.test("reverifies a scoped coder repair without rerunning completed tasks", async subtest => {
    let checks = 0;
    phaseCommand = command => {
      if (command === "verify-phase-one") {
        checks++;
        return files.get(`/app/${dbFile}`) === "export const db = 2;\n"
          ? { exitCode: 0 }
          : { exitCode: 1, stderr: `TypeError: invalid value (/app/${dbFile}:1:1)` };
      }
    };
    mockModel(subtest, prompt => {
      if (prompt.includes("OUTPUT FORMAT")) return { affectedFiles: [dbFile], fix: "Correct the failing value." };
      if (prompt.includes("Extract these patterns")) return {};
      return { files: [{ path: dbFile, content: "export const db = 2;\n" }] };
    });
    const { state, events } = await runPhaseBuild("phase-coder-recovery", [phaseOne]);
    assert.equal(checks, 2);
    assert.equal(state.error, null);
    assert.equal(state.taskStatuses["setup-db"], "done");
    assert.equal(state.taskStatuses["phase-1-verified"], "done");
    assert.equal(state.taskAttempts, null);
    assert.deepEqual(events.filter(event => event.type === "phase_repair").map(event => event.status),
      ["pending", "planned", "applied", "verified"]);
    assert.equal(events.some(event => event.agent === "executorAgent"), false);
  });

  await t.test("hands full sanitized diagnostics to the existing agents and caps repairs at three", async subtest => {
    let checks = 0;
    let repairs = 0;
    phaseCommand = command => {
      if (command === "verify-phase-one") {
        checks++;
        return { exitCode: 1, stderr: `TypeError: check ${checks} (/app/${dbFile}:1:1)\n${diagnosticTail}` };
      }
    };
    const model = mockModel(subtest, prompt => {
      assert.match(prompt, /verify-phase-one/);
      assert.match(prompt, /"exitCode": 1/);
      assert.ok(prompt.includes("Full stack context\\n".repeat(500)));
      assert.match(prompt, /end of stderr/);
      assert.doesNotMatch(prompt, /fixture-secret-value|\x1b/);
      if (prompt.includes("OUTPUT FORMAT")) return { affectedFiles: [dbFile, "backend/src/routes.js"], fix: "Correct the failing value." };
      repairs++;
      return { files: [
        { path: dbFile, content: `export const db = ${100 + repairs};\n` },
        { path: "backend/src/routes.js", content: "unexpected change" },
      ] };
    });
    const { state } = await runPhaseBuild("phase-repair-exhausted", [phaseOne, phaseTwo]);
    assert.equal(checks, 4);
    assert.equal(repairs, 3);
    assert.equal(model.mock.calls.length, 6);
    assert.equal(state.tokenUsage.calls.length, 6);
    assert.match(state.error, /Repair limit reached after 3 attempts/);
    assert.equal(state.taskStatuses["phase-2-verified"], undefined);
    assert.equal(files.get("/app/backend/src/routes.js"), "export const routes = 1;\n");
  });

  await t.test("stops before a model repair call when the budget is spent", async subtest => {
    phaseCommand = command => command === "verify-phase-one"
      ? { exitCode: 1, stderr: `SyntaxError: invalid syntax (/app/${dbFile}:1:1)` }
      : undefined;
    const model = mockModel(subtest, () => ({}));
    const { state } = await runPhaseBuild("phase-repair-budget", [phaseOne], 0);
    assert.equal(model.mock.calls.length, 0);
    assert.match(state.error, /reached its model usage budget/);
    assert.equal(state.taskStatuses["phase-1-verified"], "failed");
  });
  phaseCommand = undefined;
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
