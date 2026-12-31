import { agentContext, agentLog } from "../utils/agentLog.js";
/**
 * snapshotManager.js — Git Snapshot After Successful Task
 * 
 * After executor says "pass", we commit + tag the sandbox.
 * This creates a rollback point the Debugger can use later.
 * 
 * Zero LLM calls — pure git operations.
 */

import { snapshot } from "../utils/sandboxManager.js";

export async function snapshotManagerNode(state) {
  agentLog.log("\n📸 [Snapshot] Saving checkpoint...\n");

  const { currentTask, sandboxId } = state;

  if (!sandboxId || !currentTask) {
    return { error: "Saving a snapshot requires a sandbox and an active task" };
  }

  const repairedPhase = currentTask.type === "phase_verification";
  const message = repairedPhase
    ? `Verified phase ${currentTask.phase.phaseNumber} after repair`
    : `Task ${currentTask.taskId}: ${currentTask.title}`;
  const result = await snapshot(sandboxId, message);

  if (result.success) {
    agentLog.log(`   ✅ Snapshot: ${result.tag} — "${message}"`);
  } else {
    return { error: `Could not save the snapshot for ${currentTask.taskId}: ${result.error}` };
  }

  const workspaceBackup = await agentContext()?.resources?.backup?.(sandboxId, result.tag);

  if (repairedPhase) {
    return {
      workspaceBackup: workspaceBackup || state.workspaceBackup,
      lastSnapshotTag: result.tag,
      currentPhase: "phase_verified",
      phaseRepair: null,
      currentTask: null,
    };
  }

  return {
    workspaceBackup: workspaceBackup || state.workspaceBackup,
    lastSnapshotTag: result.tag,
    taskStatuses: { [currentTask.taskId]: "done" },
    // Reset review and debug state for next task
    reviewResult: { verdict: "", issues: [], reviewCycle: 0 },
    executionResult: { result: "", output: "", errors: "" },
    debugState: { tier: 1, attempts: 0, maxAttempts: 3, rollbackAttempted: false },
    coderOutput: null,
    contextPackage: null,
    currentTask: null,
  };
}
