import { Command } from "@langchain/langgraph";
import { getSandboxInfo, reconnectSandbox } from "./utils/sandboxManager.js";
import { withAgentContext } from "./utils/agentLog.js";
import { sanitizeBuildText } from "./utils/sanitizeBuildText.js";

const graphConfig = threadId => ({ configurable: { thread_id: threadId }, recursionLimit: 500 });

function pendingQuestion(snapshot) {
  const interrupt = snapshot.tasks?.flatMap(task => task.interrupts || [])[0];
  return interrupt && {
    id: interrupt.id,
    kind: interrupt.value.kind,
    questions: (interrupt.value.questions || []).slice(0, 8).map(question => String(question).slice(0, 1000)),
    choices: interrupt.value.choices,
  };
}

export function createAgentRunner(graph) {
  const checkpoint = threadId => graph.getState(graphConfig(threadId));

  async function run({ threadId, requirement, tokenBudget, response, logger, signal, lease, resources, onEvent, onDiagnostic }) {
    return withAgentContext({ logger, signal, lease, resources, onDiagnostic }, async () => {
      let config = { ...graphConfig(threadId), signal };
      const previous = await checkpoint(threadId);
      let question = pendingQuestion(previous);
      if (question && !response) return { state: previous.values, question };
      if (question && response?.id !== question.id) return { state: previous.values, question };
      const values = previous.values;
      if (values.error && !previous.next.length) return { state: values };
      if (values.sandboxId) {
        const known = getSandboxInfo(values.sandboxId);
        const available = known && values.sandboxMetadata?.provider !== "e2b";
        if (!available && !await reconnectSandbox(values.sandboxId, values.sandboxMetadata?.provider)) {
          const backup = values.workspaceBackup;
          let restored = false;
          if (backup && resources?.restore) {
            for await (const saved of graph.getStateHistory(config, { limit: 100 })) {
              const next = saved.next[0];
              const repairedSnapshot = next === "patternExtractor" && saved.values.currentPhase === "phase_verified";
              if (saved.values.workspaceBackup?.key !== backup.key || (next !== "selectNextTask" && !repairedSnapshot)) continue;
              const workspace = await resources.restore(saved.values, backup);
              if (!workspace) break;
              if (values.currentPhase === "phase_verification" && values.phaseRepair?.attempts) {
                // Keep the retry budget when restored files precede the in-flight repair.
                workspace.phaseRepair = {
                  ...values.phaseRepair, installs: [], retriedCommand: false, history: [],
                  pendingInstalls: [], modifiedFiles: [],
                };
                workspace.taskStatuses = Object.fromEntries(Object.entries(values.taskStatuses || {}).filter(([key, status]) => {
                  const phase = /^phase-(\d+)-verified$/.exec(key);
                  return phase && Number(phase[1]) < values.phaseRepair.phaseNumber && status === "done";
                }));
              }
              const updated = await graph.updateState(saved.config, workspace, "snapshotManager");
              config = { ...config, ...updated, signal };
              restored = true;
              question = undefined;
              await onEvent?.({ type: "sandbox_ready", message: "Restored the workspace from its last saved checkpoint" });
              break;
            }
          }
          if (!restored) return { interrupted: "The saved sandbox expired and no restorable workspace snapshot is available." };
        } else {
          await resources?.trackSandbox?.(values.sandboxId);
          if (values.userRequirement && !previous.next.length && !question) return { state: values };
        }
      } else if (values.userRequirement && !previous.next.length && !question) {
        return { state: values };
      }

      const input = question
        ? new Command({ resume: { [question.id]: response.answer } })
        : values.userRequirement ? null : { userRequirement: requirement, tokenBudget };
      const stream = await graph.stream(input, { ...config, streamMode: ["tasks", "updates"] });
      for await (const [mode, value] of stream) {
        signal?.throwIfAborted();
        if (!onEvent) continue;
        if (mode === "tasks" && value.name && Object.hasOwn(value, "input")) {
          await onEvent({ type: "agent_started", agent: value.name, message: `Starting ${value.name}` });
          if (value.name === "executorAgent" || value.name === "phaseVerification") {
            await onEvent({ type: "test_started", agent: value.name });
          }
        }
        if (mode !== "updates") continue;
        for (const [agent, update] of Object.entries(value)) {
          if (agent.startsWith("__") || !update) continue;
          await onEvent({ type: "agent_completed", agent, message: `Finished ${agent}` });
          if (agent === "setupSandbox" && update.sandboxId) await onEvent({ type: "sandbox_created", message: "Workspace created" });
          if (agent === "sandboxHealthCheck" && update.sandboxHealthy) await onEvent({ type: "sandbox_ready", message: "Workspace ready" });
          if (agent === "selectNextTask" && update.currentPhase === "dev_loop" && update.currentTask) {
            await onEvent({ type: "task_started", taskId: update.currentTask.taskId });
          }
          if (agent === "snapshotManager" && update.taskStatuses) {
            for (const taskId of Object.keys(update.taskStatuses)) await onEvent({ type: "task_completed", taskId });
          }
          if (agent === "coderAgent") {
            for (const { path } of (update.coderOutput?.files || []).slice(0, 20)) {
              if (typeof path === "string" && path.length <= 256 && !/(^|\/)\.env(?:\.|$)/.test(path)) {
                await onEvent({ type: "file_updated", path });
              }
            }
          }
          if (agent === "executorAgent") {
            const { result, errors } = update.executionResult || {};
            await onEvent({ type: "test_completed", result });
            if (result === "fail") {
              const detail = sanitizeBuildText(errors)?.trim().replace(/\s+/g, " ").slice(0, 600);
              const message = detail ? `Task verification failed. ${detail}` : "Task verification failed";
              onDiagnostic?.("warn", "task_verification_failed", { node: agent, message });
              await onEvent({ type: "task_failed", message });
            }
          }
          if (update.phaseRepair?.message) {
            const { phaseNumber, status, message } = update.phaseRepair;
            await onEvent({ type: "phase_repair", phaseNumber, status, message });
          } else if (agent === "phaseVerification" && update.error) {
            await onEvent({ type: "phase_repair", status: "failed", message: update.error });
          }
        }
      }
      const snapshot = await checkpoint(threadId);
      return { state: snapshot.values, question: pendingQuestion(snapshot) };
    });
  }

  return { run, checkpoint };
}

export function normalizeAnswer(question, answer) {
  if (question.kind === "escalation") {
    if (!question.choices?.includes(answer?.choice)) return null;
    if (answer.choice !== "guide") return { choice: answer.choice };
    const guidance = typeof answer.guidance === "string" && answer.guidance.trim();
    return guidance && guidance.length <= 4000 ? { choice: answer.choice, guidance } : null;
  }
  const text = typeof answer === "string" ? answer.trim() : "";
  return text && text.length <= 8000 ? text : null;
}
