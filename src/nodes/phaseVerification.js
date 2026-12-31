import { agentContext, agentLog } from "../utils/agentLog.js";
import { failureFingerprint, MAX_PHASE_REPAIRS, repairPath, stopPhaseRepair } from "../utils/phaseRepair.js";
import { executeCommand, getFileList } from "../utils/sandboxManager.js";
import { sanitizeBuildText } from "../utils/sanitizeBuildText.js";

function moduleCheckCommand(command) {
  // Older plans can contain a standalone CommonJS load check for a generated JS module.
  const check = /^\s*node\s+-e\s+(['"])require\((['"])(\.\/(?:backend|frontend)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.m?js)\2\);?\1\s*$/.exec(command);
  if (!check || check[1] === check[2]) return command;
  return `node --input-type=module -e 'await import("${check[3]}")'`;
}

export async function phaseVerificationNode(state) {
  const { currentTask, sandboxId } = state;
  const phase = currentTask?.phase;
  if (!phase) return { error: "Phase verification requires a phase" };
  if (!sandboxId) return { error: "Phase verification requires a sandbox" };

  const { phaseNumber } = phase;
  const repair = state.phaseRepair?.phaseNumber === phaseNumber
    ? state.phaseRepair
    : { phaseNumber, attempts: 0, history: [] };
  const files = new Set(await getFileList(sandboxId));
  const expected = [...new Set((phase.tasks || [])
    .filter(task => state.taskStatuses?.[task.taskId] !== "skipped")
    .flatMap(task => task.filesToCreate || [])
    .map(file => file.replace(/^\/+|^\.\//, "")))];
  const missingFiles = expected.filter(file => !files.has(file)).sort();

  const command = phase.verificationCommand && moduleCheckCommand(phase.verificationCommand);
  const result = command && await executeCommand(sandboxId, command, 15000);
  agentContext()?.signal?.throwIfAborted();

  if (!missingFiles.length && (!result || result.exitCode === 0)) {
    const message = `Phase ${phaseNumber} verification passed${repair.attempts ? ` after ${repair.attempts} repair attempt(s)` : ""}.`;
    agentLog.log(message);
    return {
      taskStatuses: { [`phase-${phaseNumber}-verified`]: "done" },
      phaseRepair: repair.attempts ? { phaseNumber, status: "verified", message } : null,
      error: null,
    };
  }

  const failed = result && result.exitCode !== 0;
  const exitCode = result?.exitCode;
  const stderr = failed ? sanitizeBuildText(result.stderr || "") : "";
  const stdout = failed ? sanitizeBuildText(result.stdout || "") : "";
  const output = stderr || stdout;
  const commandError = /\b(?:ERR_REQUIRE_ESM|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ReferenceError|TypeError|EAI_AGAIN|ETIMEDOUT|ECONNRESET)\b/.exec(output)?.[0];
  const moduleError = commandError === "ERR_MODULE_NOT_FOUND" || commandError === "MODULE_NOT_FOUND";
  const missingPackage = moduleError
    ? /Cannot find (?:package|module) ['"]((?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]{0,100})['"]/.exec(output)?.[1]
    : undefined;

  const safeCommand = sanitizeBuildText(command);
  const mentioned = new Set();
  for (const match of `${output}\n${safeCommand || ""}`.matchAll(/(?:file:\/\/)?(?:\/app\/|\.\/)?[\w.-]+(?:\/[\w.-]+)*/g)) {
    const file = repairPath(match[0].replace(/^file:\/\//, ""));
    if (files.has(file)) mentioned.add(file);
  }

  // Prefer the importing service from the error, then the service in the command.
  const importer = /(?:imported from |Require stack:\s*[-]\s*)(?:file:\/\/)?(?:\/app\/|\.\/)?(backend|frontend)\//.exec(output)?.[1];
  const services = ["backend", "frontend"].filter(service =>
    new RegExp(`(?:^|[^\\w./-])(?:/app/|\\./)?${service}(?:/|\\b)`).test(safeCommand || ""));
  const plannedServices = missingPackage ? ["backend", "frontend"].filter(service => {
    const planned = state.blueprint?.dependencies?.[service];
    return Object.hasOwn(planned?.dependencies ?? {}, missingPackage) || Object.hasOwn(planned?.devDependencies ?? {}, missingPackage);
  }) : [];
  const service = importer || (services.length === 1 ? services[0] : undefined)
    || (plannedServices.length === 1 ? plannedServices[0] : undefined);
  const manifest = service && `${service}/package.json`;
  if (manifest && files.has(manifest) && (missingPackage || /Missing script/i.test(output))) mentioned.add(manifest);

  const missing = missingFiles.map(repairPath).filter(Boolean);
  const relevantFiles = [...new Set([
    ...missing,
    ...mentioned,
    ...(!mentioned.size && !missing.length ? expected.map(repairPath).filter(file => files.has(file)) : []),
  ])].sort();
  const detail = commandError || output.split("\n").find(line => /error|failed|not found/i.test(line))?.trim().slice(0, 240);
  const reason = [
    missingFiles.length && `${missingFiles.length} expected file(s) missing`,
    failed && `verification command exited ${exitCode}${detail ? ` (${detail}${missingPackage ? ` ${missingPackage}` : ""})` : ""}`,
    failed && result.truncated && "command output reached the sandbox capture limit",
  ].filter(Boolean).join(", ");
  const failure = {
    command: failed ? safeCommand : null,
    exitCode: failed ? exitCode : null,
    stderr, stdout, truncated: Boolean(result?.truncated), reason, missingPackage, service,
    missingFiles: missingFiles.map(sanitizeBuildText),
    files: relevantFiles,
  };
  const next = { ...repair, failure };
  agentLog.diagnostic("error", "phase_verification_failed", {
    node: "phaseVerification", phaseNumber, missingFiles: missingFiles.length, exitCode, commandError,
    ...(plannedServices.length && { missingPackage }),
  });

  const transient = exitCode === 124 || /^(?:EAI_AGAIN|ETIMEDOUT|ECONNRESET)$/.test(commandError || "");
  if ([126, 127].includes(exitCode) || /The required Docker sandbox container is unavailable/.test(output) ||
      (!relevantFiles.length && !transient && !(service && missingPackage))) {
    return stopPhaseRepair(next, `${reason}. No repairable workspace cause was found.`);
  }
  const fingerprint = await failureFingerprint(sandboxId, failure);
  if (repair.history.includes(fingerprint)) {
    return stopPhaseRepair(next, `${reason}. The same failure recurred without progress.`);
  }
  if (repair.attempts >= MAX_PHASE_REPAIRS) {
    return stopPhaseRepair(next, `${reason}. Repair limit reached after ${repair.attempts} attempts.`);
  }

  const attempts = repair.attempts + 1;
  const message = `Phase ${phaseNumber} repair ${attempts}/${MAX_PHASE_REPAIRS} scheduled. ${reason}.`;
  agentLog.log(message);
  return {
    phaseRepair: { ...next, attempts, history: [...repair.history, fingerprint], transient, status: "pending", message },
    error: null,
  };
}

export function phaseVerificationRouter(state) {
  if (state.error) return "__end__";
  if (state.phaseRepair?.status === "pending") return "debuggerAgent";
  if (state.phaseRepair?.status === "verified") return "snapshotManager";
  return "patternExtractor";
}
