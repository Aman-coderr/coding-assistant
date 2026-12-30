import { agentLog } from "../utils/agentLog.js";
import { interrupt } from "@langchain/langgraph";

export function humanEscalationNode(state) {
  const { choice: answer, guidance } = interrupt({
    kind: "escalation",
    questions: [`Choose how to continue with ${state.currentTask?.title || "the current task"}`],
    choices: ["guide", "skip", "simplify"],
  });

  if (answer === "skip") {
    agentLog.log("   ⏭️ Skipping task");
    return {
      taskStatuses: { [state.currentTask?.taskId]: "skipped" },
      currentTask: null,
      reviewResult: { verdict: "", issues: [], reviewCycle: 0 },
      debugState: { tier: 1, attempts: 0, maxAttempts: 3, rollbackAttempted: false },
    };
  }

  if (answer === "simplify") {
    agentLog.log("   ✂️ Will simplify task");
    return {}; // Route to simplifyTask
  }

  return {
    reviewResult: {
      verdict: "rejected",
      issues: [`HUMAN GUIDANCE: ${guidance}`],
      reviewCycle: 0,
    },
    debugState: { tier: 1, attempts: 0, maxAttempts: 3, rollbackAttempted: false },
  };
}

/**
 * Router: skip → selectNextTask, simplify → simplifyTask, guidance → coderAgent
 */
export function humanEscalationRouter(state) {
  // Move on after the user skips a task.
  if (state.taskStatuses?.[state.currentTask?.taskId] === "skipped" || !state.currentTask) {
    return "selectNextTask";
  }
  // If review has human guidance
  if (state.reviewResult?.issues?.some(i => i.startsWith("HUMAN GUIDANCE"))) {
    return "coderAgent";
  }
  return "simplifyTask";
}
