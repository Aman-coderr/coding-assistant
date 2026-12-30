import assert from "node:assert/strict";
import test from "node:test";
import { blueprintValidatorNode, blueprintValidatorRouter } from "../src/agents/blueprintValidator.js";
import { executorAgentNode } from "../src/agents/executorAgent.js";
import { buildGraph } from "../src/config/graph.js";
import { deploymentVerifierNode, deploymentVerifierRouter } from "../src/nodes/deploymentVerifier.js";

test("the compiled workflow stops when sandbox setup produces no sandbox", async () => {
  const graph = buildGraph();
  const config = { configurable: { thread_id: "missing-sandbox" } };
  await graph.updateState(config, { sandboxId: "" }, "setupSandbox");
  const result = await graph.invoke(null, config);
  assert.equal(result.error, "No sandbox ID — setup may have failed");
  assert.equal(result.deploymentAttempts, 0);
  assert.deepEqual((await graph.getState(config)).next, []);
});

test("an in-progress task prevents deployment", async () => {
  const graph = buildGraph();
  const config = { configurable: { thread_id: "unfinished-task" } };
  await graph.updateState(config, {
    sandboxHealthy: true,
    taskQueue: { phases: [{ phaseNumber: 1, tasks: [{ taskId: "setup-1" }] }] },
    taskStatuses: { "setup-1": "in_progress" },
  }, "sandboxHealthCheck");
  const result = await graph.invoke(null, config);
  assert.match(result.error, /unfinished tasks: setup-1/);
  assert.equal(result.deploymentAttempts, 0);
});

test("failed phase verification stops the workflow", async () => {
  const graph = buildGraph();
  const config = { configurable: { thread_id: "failed-phase" } };
  await graph.updateState(config, {
    currentTask: { taskId: "phase-1-verify", phase: { phaseNumber: 1 } },
    currentPhase: "phase_verification",
  }, "selectNextTask");
  const result = await graph.invoke(null, config);
  assert.match(result.error, /Phase verification requires a sandbox/);
  assert.equal(result.deploymentAttempts, 0);
});

test("unresolved blueprint issues remain invalid after retries", async () => {
  const result = await blueprintValidatorNode({
    blueprint: { dbSchema: { tables: [] }, entities: [{ name: "User" }] },
    blueprintValidation: { validationCycles: 2 },
  });
  assert.equal(result.blueprintValidation.isValid, false);
  assert.match(result.error, /Blueprint validation failed/);
  assert.equal(blueprintValidatorRouter(result), "__end__");
});

test("execution and deployment fail without a sandbox", async () => {
  const execution = await executorAgentNode({ currentTask: { taskId: "setup-1" } });
  assert.equal(execution.executionResult.result, "fail");
  const deployment = await deploymentVerifierNode({});
  assert.equal(deployment.executionResult.result, "fail");
  assert.match(deployment.error, /requires a sandbox/);
  assert.equal(deploymentVerifierRouter(deployment), "__end__");
});

test("the architect skips backend model calls for a frontend-only spec", async () => {
  const { architectStep1Node, architectStep2Node, architectStep3Node } = await import("../src/agents/architectAgent.js");
  const state = { clarifiedSpec: { backendRequired: false, databaseRecommendation: null } };
  assert.deepEqual(await architectStep1Node(state), { blueprint: { entities: [] } });
  assert.deepEqual(await architectStep2Node(state), { blueprint: { dbSchema: { tables: [] } } });
  assert.deepEqual(await architectStep3Node(state), { blueprint: { apiEndpoints: [] } });
});

test("plan validation accepts browser-only tasks and rejects a forward dependency", async () => {
  const { validatePlan } = await import("../src/agents/plannerAgent.js");
  const blueprint = { dependencies: { frontend: {} } };
  const setup = { taskId: "setup", filesToCreate: ["frontend/index.html"], filesNeeded: ["frontend/package.json"] };
  const app = { taskId: "app", filesToCreate: ["frontend/src/main.jsx"], filesNeeded: ["frontend/index.html"] };
  assert.equal(validatePlan({ phases: [{ phaseNumber: 1, tasks: [setup, app] }] }, blueprint), null);
  assert.match(validatePlan({ phases: [{ phaseNumber: 1, tasks: [app, setup] }] }, blueprint), /before it is created/);
  assert.match(validatePlan({ phases: [{ phaseNumber: 1, tasks: [setup, { ...app, taskId: "setup" }] }] }, blueprint), /duplicate/);
});
