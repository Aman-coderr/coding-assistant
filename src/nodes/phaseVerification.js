import { agentLog } from "../utils/agentLog.js";
/**
 * phaseVerification.js — Phase-Level Verification
 * 
 * After all tasks in a phase complete, verify the phase works as a whole.
 * Individual tasks might pass but the integration could be broken.
 * 
 * For now: basic file existence and structure checks.
 * With Docker: would run actual servers, test API responses, etc.
 * 
 * Zero LLM calls — pure verification.
 */

import { executeCommand, getFileList } from "../utils/sandboxManager.js";

function moduleCheckCommand(command) {
  // Older plans can contain a standalone CommonJS load check for a generated JS module.
  const check = /^\s*node\s+-e\s+(['"])require\((['"])(\.\/(?:backend|frontend)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.m?js)\2\);?\1\s*$/.exec(command);
  if (!check || check[1] === check[2]) return command;
  return `node --input-type=module -e 'await import("${check[3]}")'`;
}

export async function phaseVerificationNode(state) {
  agentLog.log("\n🏁 [Phase Verification] Checking phase integrity...\n");

  const { currentTask, sandboxId } = state;
  const phase = currentTask?.phase;

  if (!phase) {
    agentLog.log("   ⚠️ No phase info");
    return { error: "Phase verification requires a phase" };
  }

  const errors = [];
  const outputs = [];
  if (!sandboxId) return { error: "Phase verification requires a sandbox" };
  const files = new Set(await getFileList(sandboxId));

  // Check: all files from this phase exist
  const phaseTasks = phase.tasks || [];
  for (const task of phaseTasks) {
    if (state.taskStatuses?.[task.taskId] === "skipped") continue;
    for (const filePath of (task.filesToCreate || [])) {
      if (files.has(filePath.replace(/^\/+/, ""))) {
        outputs.push(`✓ ${filePath} exists`);
      } else {
        errors.push(`Missing: ${filePath} (from task ${task.taskId})`);
      }
    }
  }

  const missingFiles = errors.length;
  let exitCode;
  let commandError;
  // Run phase verification command if provided
  if (phase.verificationCommand && sandboxId) {
    const command = moduleCheckCommand(phase.verificationCommand);
    const result = await executeCommand(sandboxId, command, 15000);
    exitCode = result.exitCode;
    if (result.exitCode === 0) {
      outputs.push(`✓ Verification command passed: ${command}`);
    } else {
      const output = result.stderr || result.stdout || "";
      commandError = /\b(?:ERR_REQUIRE_ESM|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError|TypeError)\b/.exec(output)?.[0];
      errors.push(`Verification command exited ${result.exitCode}: ${output}`);
    }
  }

  const passed = errors.length === 0;
  if (!passed) {
    agentLog.diagnostic("error", "phase_verification_failed", {
      node: "phaseVerification", phaseNumber: phase.phaseNumber, missingFiles, exitCode, commandError,
    });
  }

  agentLog.log(`   ${passed ? "✅" : "❌"} Phase ${phase.phaseNumber} (${phase.phaseName}): ${passed ? "PASSED" : "FAILED"}`);
  outputs.forEach(o => agentLog.log(`   ${o}`));
  errors.forEach(e => agentLog.log(`   ❌ ${e}`));

  return {
    taskStatuses: { [`phase-${phase.phaseNumber}-verified`]: passed ? "done" : "failed" },
    error: passed ? null : `Phase ${phase.phaseNumber} verification failed: ${errors.join("; ")}`,
  };
}

export function phaseVerificationRouter(state) {
  return state.error ? "__end__" : "patternExtractor";
}
