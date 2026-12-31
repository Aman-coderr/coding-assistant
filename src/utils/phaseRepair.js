import { createHash } from "node:crypto";
import { agentContext, agentLog } from "./agentLog.js";
import { executeCommand, readFile } from "./sandboxManager.js";
import { sanitizeBuildText } from "./sanitizeBuildText.js";

export const MAX_PHASE_REPAIRS = 3;

export function repairPath(file) {
  if (typeof file !== "string") return null;
  const relative = file.replace(/^\/app\//, "").replace(/^\.\//, "");
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(relative)
    || relative.split("/").some(part => /^(?:\.|\.\.|\.git|\.npmrc|\.env(?:\..*)?|node_modules)$/.test(part))) return null;
  return relative;
}

export async function readRepairFiles(sandboxId, paths) {
  const files = [];
  for (const file of paths) {
    files.push({ path: file, content: await readFile(sandboxId, file, { exactPath: true }) });
  }
  return files;
}

export async function failureFingerprint(sandboxId, failure) {
  const contents = await readRepairFiles(sandboxId, failure.files);
  const output = failure.stderr || failure.stdout;
  const lines = output.split("\n").filter(line => /\b(?:error|failed|cannot|not found)\b/i.test(line));
  const error = lines.length ? lines.join("\n") : output;
  return createHash("sha256").update(JSON.stringify([
    failure.command, failure.exitCode, failure.missingFiles,
    error.replace(/:\d+(?::\d+)?\b/g, ":#").replace(/\s+/g, " ").trim(),
    contents,
  ])).digest("hex");
}

export function repairContext(state) {
  const { phaseRepair, currentTask } = state;
  const { phaseNumber, phaseName, tasks = [] } = currentTask.phase;
  return JSON.stringify({
    phase: { phaseNumber, phaseName, tasks: tasks.map(({ taskId, title, filesToCreate }) => ({ taskId, title, filesToCreate })) },
    attempt: phaseRepair.attempts,
    ...phaseRepair.failure,
    previousRepair: phaseRepair.lastAction,
  }, null, 2);
}

export function stopPhaseRepair(repair, reason) {
  const message = `Phase ${repair.phaseNumber} verification failed. ${reason}`;
  agentLog.warn(message);
  return {
    phaseRepair: { ...repair, status: "failed", message },
    taskStatuses: { [`phase-${repair.phaseNumber}-verified`]: "failed" },
    error: message,
  };
}

export function phaseRepairBudgetStop(repair, error) {
  if (!/TOKEN_BUDGET_EXCEEDED|LLM_TOKEN_LIMIT/.test(error.message)) throw error;
  return stopPhaseRepair(repair, `The build reached its model usage budget. ${repair.failure.reason}`);
}

export async function installMissingPhasePackage(state) {
  const { failure, installs = [] } = state.phaseRepair;
  const { service, missingPackage } = failure;
  if (!service || !missingPackage) return null;
  const key = `${service}:${missingPackage}`;
  if (installs.includes(key)) return null;

  const file = `${service}/package.json`;
  const contents = await readFile(state.sandboxId, file, { exactPath: true });
  if (!contents) return null;
  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch {
    return null;
  }
  const planned = state.blueprint?.dependencies?.[service];
  const declaredField = ["dependencies", "devDependencies", "optionalDependencies"].find(field =>
    Object.hasOwn(manifest?.[field] ?? {}, missingPackage));
  const field = declaredField || ["dependencies", "devDependencies"].find(field =>
    Object.hasOwn(planned?.[field] ?? {}, missingPackage));
  const version = declaredField ? manifest[field][missingPackage] : planned?.[field]?.[missingPackage];
  // Use registry versions or ranges from the manifest or blueprint.
  if (typeof version !== "string" || !/^(?:[~^<>=*\dvx][\w.*+|~^<>= -]*|latest)$/.test(version)) return null;

  const dev = field === "devDependencies";
  const flag = declaredField ? "--no-save" : dev ? "--save-dev" : "--save-prod";
  agentLog.log(`Phase ${state.phaseRepair.phaseNumber} repair ${state.phaseRepair.attempts}/${MAX_PHASE_REPAIRS}. Installing ${missingPackage} in ${service}.`);
  const result = await executeCommand(state.sandboxId,
    `cd /app/${service} && npm install --ignore-scripts --no-audit --no-fund ${flag}${dev ? " --include=dev" : ""} -- '${missingPackage}@${version}'`, 120000);
  agentContext()?.signal?.throwIfAborted();
  return {
    installs: [...installs, key],
    lastAction: result.exitCode === 0
      ? `Installed ${missingPackage} in ${service}.`
      : `Installing ${missingPackage} in ${service} exited ${result.exitCode}.\n${sanitizeBuildText(result.stderr || result.stdout || "")}`,
    succeeded: result.exitCode === 0,
  };
}
