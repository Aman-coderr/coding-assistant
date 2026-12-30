import { agentLog } from "../utils/agentLog.js";
/**
 * sandboxHealthCheck.js — LangGraph Node ⭐ V2 NEW
 * 
 * Runs health checks on the sandbox.
 * If healthy → proceed to dev loop (selectNextTask in Phase 4).
 * If unhealthy → stop with a diagnostic.
 * 
 * Zero LLM calls — pure verification logic.
 */

import { healthCheck } from "../utils/sandboxManager.js";

export async function sandboxHealthCheckNode(state) {
  agentLog.log("\n🏥 [Sandbox Health Check] Verifying workspace...\n");

  const { sandboxId } = state;

  if (!sandboxId) {
    agentLog.log("   ❌ No sandbox ID found");
    return {
      sandboxHealthy: false,
      error: state.error || "No sandbox ID — setup may have failed",
    };
  }

  const result = await healthCheck(sandboxId);

  if (result.healthy) {
    agentLog.log("   ✅ All health checks passed!");
    agentLog.log(`   📂 Sandbox path: ${result.sandboxPath}`);
    return {
      sandboxHealthy: true,
    };
  }

  // Health check failed
  agentLog.log("   ❌ Health check failures:");
  result.failures.forEach(f => agentLog.log(`   • ${f}`));

  return {
    sandboxHealthy: false,
    error: `Sandbox unhealthy: ${result.failures.join("; ")}`,
  };
}

export function sandboxHealthRouter(state) {
  return state.sandboxHealthy ? "selectNextTask" : "__end__";
}
