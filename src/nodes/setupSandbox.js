import { agentLog } from "../utils/agentLog.js";
/**
 * setupSandbox.js — LangGraph Node
 * 
 * Takes the Architect's folder structure and dependencies,
 * creates a real project workspace on disk.
 * 
 * Zero LLM calls — pure code.
 */

import { createSandbox, getSandboxInfo } from "../utils/sandboxManager.js";

export async function setupSandboxNode(state, config) {
  agentLog.log("\n📦 [Setup Sandbox] Creating project workspace...\n");

  if (state.error) {
    agentLog.diagnostic("info", "sandbox_setup", { node: "setupSandbox", status: "skipped", reason: "prior_node_error" });
    return { sandboxId: "" };
  }

  const { folderStructure, dependencies, dbSchema } = state.blueprint;

  try {
    const sandboxId = await createSandbox(folderStructure, dependencies, dbSchema, config?.configurable?.thread_id);

    agentLog.diagnostic("info", "sandbox_setup", { node: "setupSandbox", status: "created" });
    agentLog.log(`   ✅ Sandbox created: ${sandboxId}\n`);

    return {
      sandboxId,
      sandboxMetadata: getSandboxInfo(sandboxId)?.provider === "e2b" ? getSandboxInfo(sandboxId) : null,
      currentPhase: "sandbox",
    };
  } catch (error) {
    agentLog.diagnostic("error", "sandbox_setup", { node: "setupSandbox", status: "failed", error });
    agentLog.error(`   ❌ Sandbox creation failed: ${error.message}`);
    return {
      sandboxId: "",
      error: `Sandbox creation failed: ${error.message}`,
    };
  }
}
