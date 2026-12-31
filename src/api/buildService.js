import { withAgentContext } from "../utils/agentLog.js";
import { buildLeaseKey } from "./buildStore.js";
import { ResourceLimitError } from "../utils/resourcePolicy.js";
import { randomUUID } from "node:crypto";
import { describeBuildError } from "./buildDiagnostics.js";

export const terminalStatuses = new Set(["completed", "failed", "cancelled"]);

export class BuildConflict extends Error {}

export function publicBuild(build) {
  if (!build) return null;
  const { id, status, message, question, createdAt, updatedAt, preview, artifact } = build;
  const downloadAvailable = Boolean(artifact && (!artifact.expiresAt || Date.parse(artifact.expiresAt) > Date.now()));
  return { id, status, message, question: status === "waiting" ? question : null, createdAt, updatedAt, preview, downloadAvailable };
}

export function createBuildService({ store, runner, projects, tokenBudget, timeoutMs, maxOutputTokens = 8192,
  onError = () => {}, onDiagnostic = () => {},
}) {
  const active = new Map();

  function report(buildId, level, event, { error, ...details } = {}) {
    onDiagnostic({ level, event, buildId, ...details, ...(error !== undefined && {
      error: describeBuildError(error, error?.name === "CommandExitError"),
    }) });
  }

  async function settle(build, token, status, message, patch = {}) {
    const next = { ...build, ...patch, status, message, updatedAt: new Date().toISOString() };
    const event = {
      type: status === "waiting" ? "question_required" : status === "running" ? "build_started" : `build_${status}`,
      message,
      ...(status === "waiting" ? { question: next.question } : {}),
    };
    const result = await store.save(build.id, token, next, event, status !== "cancelled" && status !== "running");
    if (result === -1) throw new Error("Cancellation requested");
    if (result !== 1) throw new Error("Execution lease lost");
    return next;
  }

  async function execute(build, token, controlOnly = false) {
    const controller = new AbortController();
    active.set(build.id, controller);
    const deadline = setTimeout(() => controller.abort(new Error("Build execution timed out")), timeoutMs);
    let renewal;
    let leaseLost = false;
    let result;
    let artifact;
    let sandboxId;
    let lastNode;
    const diagnostic = (level, event, details) => report(build.id, level, event, details);
    const heartbeat = setInterval(() => {
      if (renewal) return;
      renewal = (async () => {
        try {
          if (!await store.renew(build.id, token, controlOnly ? undefined : build.owner, sandboxId)) {
            leaseLost = true;
            controller.abort(new Error("Execution lease lost"));
          } else if (await store.cancelRequested(build.id)) {
            controller.abort(new Error("Build cancelled"));
          }
        } catch (error) {
          diagnostic("error", "build_lease_renewal_failed", { node: lastNode, error });
          leaseLost = true;
          controller.abort(new Error("Execution lease could not be renewed"));
        }
      })().finally(() => { renewal = undefined; });
    }, 5000);

    try {
      if (await store.cancelRequested(build.id)) throw new Error("Cancellation requested");
      result = await runner.run({
        threadId: build.id,
        requirement: build.requirement,
        tokenBudget,
        response: build.response,
        signal: controller.signal,
        lease: { key: buildLeaseKey(build.id), token },
        resources: {
          reserveSandbox: duration => store.reserveSandbox(build.id, token, duration, build.owner),
          trackSandbox: async id => {
            sandboxId = id;
            await store.trackSandbox(build.id, id);
          },
          reserveTokens: input => store.reserveTokens(build.id, token, input, maxOutputTokens, build.owner),
          settleTokens: (unused, day) => store.settleTokens(build.id, token, unused, day, build.owner),
          backup: (sandboxId, tag) => projects.backup?.(build.id, sandboxId, tag),
          restore: (state, backup) => projects.restore?.(build.id, state, backup),
        },
        onDiagnostic: diagnostic,
        onEvent: async event => {
          if (event.type === "agent_started") lastNode = event.agent;
          controller.signal.throwIfAborted();
          if (await store.save(build.id, token, null, event) !== 1) throw new Error("Execution lease lost");
        },
      });
      controller.signal.throwIfAborted();
      if (result.question) {
        await settle(build, token, "waiting", "Your input is required", { question: result.question, response: null });
      } else if (result.interrupted) {
        await settle(build, token, "interrupted", result.interrupted);
      } else if (result.state.error || result.state.currentPhase !== "done") {
        diagnostic("error", "build_graph_failed", {
          lastNode, sandboxCreated: Boolean(sandboxId || result.state.sandboxId),
          sandboxHealthy: result.state.sandboxHealthy,
        });
        const phaseFailure = result.state.phaseRepair?.status === "failed" && result.state.phaseRepair.message;
        if (!phaseFailure) await projects.cleanup(result.state, build.id);
        const reason = phaseFailure || result.state.error?.match(/The daily sandbox budget is exhausted|The build's sandbox runtime budget is exhausted|Builds are temporarily paused|Task retry limit reached/)?.[0];
        await settle(build, token, "failed", reason || "The agent could not complete this build");
      } else {
        artifact = await withAgentContext({ signal: controller.signal }, () => projects.complete(build.id, result.state, controller.signal));
        controller.signal.throwIfAborted();
        await settle(build, token, "completed", "Project generated", {
          artifact, preview: projects.preview(result.state, artifact), question: null, response: null,
        });
      }
    } catch (error) {
      if (controller.signal.reason?.message !== "Build cancelled" && error?.message !== "Cancellation requested") {
        diagnostic("error", "build_execution_failed", { node: lastNode, sandboxCreated: Boolean(sandboxId), error });
      }
      if (leaseLost && !artifact) return;
      try {
        const saved = await store.get(build.id);
        if (artifact && (!saved?.artifact || saved.artifact.key !== artifact.key)) {
          await projects.discardArtifact?.(build.id, artifact);
        }
        if (leaseLost || terminalStatuses.has(saved?.status)) return;
        const cancelled = await store.cancelRequested(build.id);
        const timedOut = controller.signal.aborted && !cancelled;
        if (cancelled) {
          await projects.cleanup(result?.state ?? (await runner.checkpoint(build.id)).values, build.id);
          await settle(build, token, "cancelled", "Build cancelled", { question: null, response: null });
        } else {
          const credentialError = error.message?.startsWith("Gemini rejected authentication");
          const exhausted = error.message?.startsWith("LLM_TOKEN_LIMIT") || error.message?.includes("TOKEN_BUDGET_EXCEEDED");
          const hardFailure = credentialError || exhausted || error instanceof ResourceLimitError;
          if (hardFailure) await projects.cleanup(result?.state ?? (await runner.checkpoint(build.id)).values, build.id);
          await settle(build, token, hardFailure ? "failed" : "interrupted", credentialError
            ? "The hosted Gemini credential was rejected"
            : exhausted ? "The build reached its model usage budget"
              : error instanceof ResourceLimitError ? error.message : timedOut ? "Execution timed out; resume to continue"
              : "Execution interrupted; resume to continue");
        }
      } catch (outcomeError) {
        diagnostic("error", "build_outcome_write_failed", { node: lastNode, error: outcomeError });
        onError("Could not persist build outcome");
      }
    } finally {
      clearTimeout(deadline);
      clearInterval(heartbeat);
      await renewal;
      if (active.get(build.id) === controller) active.delete(build.id);
      await store.release(build.id, token, controlOnly ? undefined : build.owner).catch(() => onError("Could not release build lease"));
    }
  }

  async function launch(id, action, response, initial, initialToken) {
    const token = initialToken || randomUUID();
    const build = initial || await store.get(id);
    const bypass = action === "cancel";
    if (!initial && !await (bypass ? store.acquire(id, token) : store.admit(build, token))) {
      throw new BuildConflict("Build is already active");
    }
    let started = false;
    try {
      const current = initial || await store.get(id);
      if (bypass) {
        if (terminalStatuses.has(current.status)) throw new BuildConflict("Build has already finished");
      } else {
        const allowed = action === "respond" ? current.status === "waiting" && response?.id === current.question?.id
          : ["queued", "interrupted", "running"].includes(current.status);
        if (!allowed) throw new BuildConflict("Build is not ready for this action");
      }
      const next = await settle(current, token, "running", action === "start" ? "Build started" : "Build execution accepted", {
        response: response ?? current.response,
      });
      started = true;
      void execute(next, token, bypass).catch(error => {
        report(id, "error", "build_worker_stopped", { error });
        onError("Build worker stopped unexpectedly");
      });
      return next;
    } finally {
      if (!started) await store.release(id, token, bypass ? undefined : build.owner);
    }
  }

  return {
    async start(owner, requirement) {
      const now = new Date().toISOString();
      const build = { id: randomUUID(), owner, requirement, status: "queued", createdAt: now, updatedAt: now };
      const token = randomUUID();
      if (!await store.admit(build, token, true)) throw new BuildConflict("Build ID already exists");
      void launch(build.id, "start", undefined, build, token).catch(error => {
        report(build.id, "error", "build_launch_failed", { error });
        onError("Build queued; use resume to retry execution");
      });
      return build;
    },
    async sweep() {
      for (const [id, sandboxId] of await store.orphanCandidates()) {
        const token = randomUUID();
        if (!await store.acquire(id, token)) {
          await store.deferSandbox(id, sandboxId);
          continue;
        }
        try {
          const build = await store.get(id);
          const preview = build?.artifact?.sandboxId === sandboxId && Date.parse(build.preview?.expiresAt);
          if (preview > Date.now()) {
            await store.deferSandbox(id, sandboxId, preview);
          } else {
            if (!await store.renew(id, token)) continue;
            await projects.destroySandbox(sandboxId);
            await store.forgetSandbox(id, sandboxId);
          }
        } catch {
          await store.deferSandbox(id, sandboxId);
          onError("Sandbox cleanup will retry");
        } finally {
          await store.release(id, token);
        }
      }
    },
    async resume(id) { return launch(id, "resume"); },
    async respond(id, response) { return launch(id, "respond", response); },
    async cancel(id) {
      if (!await store.requestCancel(id)) throw new BuildConflict("Build has already finished");
      const current = active.get(id);
      if (current) {
        current.abort(new Error("Build cancelled"));
        void runner.checkpoint(id)
          .then(snapshot => projects.cleanup(snapshot.values, id))
          .catch(() => onError("Immediate sandbox cleanup could not complete"));
      }
      else {
        try { await launch(id, "cancel"); }
        catch (error) { if (!(error instanceof BuildConflict)) throw error; }
      }
    },
  };
}
