import { agentLog } from "../utils/agentLog.js";
/**
 * selectNextTask.js — Task Selector
 * 
 * FIRST PRINCIPLES:
 * The Planner gave us a queue like:
 *   Phase 1: [task-1, task-2, task-3]
 *   Phase 2: [task-4, task-5]
 *   Phase 3: [task-6, task-7, task-8]
 * 
 * This node is the "foreman" — it looks at the queue, figures out
 * what's done and what's next, and hands the next task to the worker.
 * 
 * LOGIC:
 * 1. Find first task with status != "done" in current phase
 * 2. If all tasks in current phase done → trigger phaseVerification
 * 3. If ALL phases done → route to presentToUser
 * 
 * Zero LLM calls — pure queue logic.
 */

export function selectNextTaskNode(state) {
  agentLog.log("\n🎯 [Select Next Task] Scanning task queue...\n");

  const { taskQueue, taskStatuses } = state;
  const phases = taskQueue?.phases || [];

  if (phases.length === 0) {
    agentLog.log("   ⚠️ No phases in task queue");
    return { currentTask: null, currentPhase: "failed", error: "The build plan has no phases" };
  }

  // Walk through phases in order
  for (const phase of phases) {
    const tasks = phase.tasks || [];

    // Check if this phase has pending tasks
    for (const task of tasks) {
      const status = taskStatuses[task.taskId];
      if (!status || status === "pending") {
        agentLog.log(`   📌 Next task: ${task.taskId} — ${task.title}`);
        agentLog.log(`   Phase ${phase.phaseNumber}: ${phase.phaseName}`);
        if (task.filesToCreate?.length) {
          task.filesToCreate.forEach(f => agentLog.log(`   📄 ${f}`));
        }

        return {
          currentTask: task,
          currentPhaseIndex: phase.phaseNumber - 1,
          taskStatuses: { [task.taskId]: "in_progress" },
          currentPhase: "dev_loop",
        };
      }
    }

    // All tasks in this phase done — check if phase verification needed
    const allDone = tasks.every(t => ["done", "skipped"].includes(taskStatuses[t.taskId]));
    const phaseVerified = taskStatuses[`phase-${phase.phaseNumber}-verified`] === "done";

    if (!allDone) {
      const incomplete = tasks.filter(task => !["done", "skipped"].includes(taskStatuses[task.taskId]));
      return {
        currentTask: null,
        currentPhase: "failed",
        error: `Phase ${phase.phaseNumber} has unfinished tasks: ${incomplete.map(task => task.taskId).join(", ")}`,
      };
    }

    if (!phaseVerified) {
      agentLog.log(`   ✅ Phase ${phase.phaseNumber} (${phase.phaseName}) — all tasks done, needs verification`);
      return {
        currentTask: {
          taskId: `phase-${phase.phaseNumber}-verify`,
          type: "phase_verification",
          phase: phase,
        },
        currentPhaseIndex: phase.phaseNumber - 1,
        currentPhase: "phase_verification",
      };
    }
  }

  // All phases complete
  agentLog.log("   🎉 ALL TASKS COMPLETE!");
  return {
    currentTask: null,
    currentPhase: "done",
  };
}

/**
 * Router: decides where to go after task selection
 */
export function selectNextTaskRouter(state) {
  if (state.error || state.currentPhase === "failed") return "__end__";
  if (state.currentPhase === "done") return "presentToUser";
  if (state.currentPhase === "phase_verification") return "phaseVerification";
  if (state.currentTask) return "contextBuilder";
  return "presentToUser";
}
