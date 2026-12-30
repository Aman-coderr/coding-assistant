import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { Annotation, END, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { Sandbox, SandboxNotFoundError } from "e2b";
import { createAgentRunner } from "../src/agentRunner.js";
import { createProjects } from "../src/api/projects.js";
import { createR2Storage } from "../src/api/r2Storage.js";
import { createBuildService } from "../src/api/buildService.js";

test("R2 archives stay downloadable after the preview ends and restore source into a new sandbox", async () => {
  const objects = new Map();
  const client = {
    async send(command) {
      const { Key, Body, Bucket } = command.input;
      assert.equal(Bucket, "builds");
      if (command.constructor.name === "PutObjectCommand") {
        objects.set(Key, Buffer.from(Body));
      } else if (command.constructor.name === "GetObjectCommand") {
        const saved = objects.get(Key);
        return { Body: Readable.from([saved]), ContentLength: saved.length };
      }
    },
  };
  const storage = createR2Storage({
    R2_ACCOUNT_ID: "0".repeat(32),
    R2_ACCESS_KEY_ID: "fixture",
    R2_SECRET_ACCESS_KEY: "fixture",
    R2_BUCKET_NAME: "builds",
  }, client);
  const archive = Buffer.from("fixture archive");
  let restored;
  const sandbox = {
    getSandboxInfo: () => ({ expiresAt: "2026-01-01T00:00:00.000Z" }),
    reconnectSandbox: async () => true,
    exportProject: async () => archive,
    importProject: async (id, bytes) => { restored = { id, bytes }; },
    createSandbox: async () => "restored",
    snapshot: async () => ({ success: true, tag: "new-tag" }),
    limitPreviewLifetime: async () => {},
    destroySandbox: async () => {},
  };
  const state = { sandboxId: "example", blueprint: { dependencies: {} }, deploymentConfig: { urls: { frontend: null } } };
  const first = createProjects(null, storage, sandbox);
  const backup = await first.backup("build-id", state.sandboxId, "previous-tag");
  const artifact = await first.complete("build-id", state);
  const later = createProjects(null, storage, sandbox);
  assert.equal(artifact.storage, "r2");
  assert.equal(artifact.expiresAt, undefined);
  assert.deepEqual(await later.download({ id: "build-id", artifact }), archive);
  const recovered = await later.restore("build-id", state, backup);
  assert.equal(recovered.lastSnapshotTag, "new-tag");
  assert.deepEqual(restored, { id: "restored", bytes: archive });
  assert.equal(await later.restore("different-build", state, backup), null);
});

test("resume rewinds to the saved task rather than replaying a checkpoint with missing files", async t => {
  t.mock.method(Sandbox, "connect", async () => { throw new SandboxNotFoundError("expired"); });
  const annotation = Annotation.Root({
    userRequirement: Annotation(),
    sandboxId: Annotation(),
    sandboxMetadata: Annotation(),
    workspaceBackup: Annotation(),
    lastSnapshotTag: Annotation(),
    observedSandbox: Annotation(),
    currentPhase: Annotation(),
  });
  const graph = new StateGraph(annotation)
    .addNode("snapshotManager", () => ({}))
    .addNode("selectNextTask", state => ({ observedSandbox: state.sandboxId }))
    .addNode("finish", () => ({ currentPhase: "done" }))
    .addEdge(START, "snapshotManager")
    .addEdge("snapshotManager", "selectNextTask")
    .addEdge("selectNextTask", "finish")
    .addEdge("finish", END)
    .compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: "expired-build" } };
  const backup = { key: "devforge/checkpoints/expired-build/tag.zip" };
  const saved = await graph.updateState(config, {
    userRequirement: "build a fixture", sandboxId: "expired", sandboxMetadata: { provider: "e2b" },
    workspaceBackup: backup, lastSnapshotTag: "old-tag",
  }, "snapshotManager");
  await graph.updateState(saved, { observedSandbox: "expired" }, "selectNextTask");
  const originalProvider = process.env.SANDBOX_PROVIDER;
  const originalKey = process.env.E2B_API_KEY;
  process.env.SANDBOX_PROVIDER = "e2b";
  process.env.E2B_API_KEY = "fixture";
  t.after(() => {
    if (originalProvider === undefined) delete process.env.SANDBOX_PROVIDER;
    else process.env.SANDBOX_PROVIDER = originalProvider;
    if (originalKey === undefined) delete process.env.E2B_API_KEY;
    else process.env.E2B_API_KEY = originalKey;
  });
  const result = await createAgentRunner(graph).run({
    threadId: "expired-build",
    resources: {
      restore: async (_state, ref) => {
        assert.deepEqual(ref, backup);
        return { sandboxId: "fresh", sandboxMetadata: { provider: "e2b" }, lastSnapshotTag: "fresh-tag" };
      },
    },
  });
  assert.equal(result.state.observedSandbox, "fresh");
  assert.equal(result.state.currentPhase, "done");
});

test("orphan cleanup respects active leases and retained owner previews", async () => {
  const deleted = [];
  const deferred = [];
  const future = new Date(Date.now() + 60000).toISOString();
  const store = {
    async orphanCandidates() { return [["busy", "one"], ["preview", "two"], ["orphan", "three"]]; },
    async acquire(id) { return id !== "busy"; },
    async deferSandbox(id) { deferred.push(id); },
    async get(id) { return id === "preview" ? { artifact: { sandboxId: "two" }, preview: { expiresAt: future } } : null; },
    async renew() { return true; },
    async forgetSandbox() {},
    async release() {},
  };
  const projects = { async destroySandbox(id) { deleted.push(id); } };
  await createBuildService({ store, projects }).sweep();
  assert.deepEqual(deferred, ["busy", "preview"]);
  assert.deepEqual(deleted, ["three"]);
});
