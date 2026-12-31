import { agentContext, agentLog } from "../utils/agentLog.js";
import {
  failureFingerprint, logPhaseRepair, MAX_PHASE_REPAIRS, repairPath, runPhaseDependencyInstall,
  stopPhaseRepair, verificationErrors,
} from "../utils/phaseRepair.js";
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
  const expected = [...new Set((phase.tasks || [])
    .filter(task => state.taskStatuses?.[task.taskId] !== "skipped")
    .flatMap(task => task.filesToCreate || [])
    .map(file => file.replace(/^\/+|^\.\//, "")))];
  const pendingInstalls = [...(repair.pendingInstalls || [])];
  let command;
  let result;
  for (const service of pendingInstalls.slice()) {
    command = `cd /app/${service} && npm install --ignore-scripts --include=dev --no-audit --no-fund`;
    result = await runPhaseDependencyInstall(sandboxId, service, command);
    logPhaseRepair("phase_repair_dependencies", repair, {
      action: "install_manifest_dependencies", command, exitCode: result.exitCode,
      affectedFiles: result.affectedFiles, modifiedFiles: result.modifiedFiles,
      installError: result.exitCode ? verificationErrors(
        sanitizeBuildText(result.stderr || ""), sanitizeBuildText(result.stdout || "")
      ).rootError?.slice(0, 1000) : undefined,
    });
    if (result.exitCode !== 0) break;
    pendingInstalls.shift();
  }
  const files = new Set(await getFileList(sandboxId));
  const missingFiles = expected.filter(file => !files.has(file)).sort();
  if (!pendingInstalls.length) {
    command = phase.verificationCommand && moduleCheckCommand(phase.verificationCommand);
    result = command && await executeCommand(sandboxId, command, 15000);
  }
  agentContext()?.signal?.throwIfAborted();

  if (!missingFiles.length && (!result || result.exitCode === 0)) {
    if (repair.attempts) logPhaseRepair("phase_repair_verification", repair, {
      result: "passed", exitCode: result?.exitCode, verificationCommand: sanitizeBuildText(command), cwd: "/app",
    });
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
  const output = `${stderr}\n${stdout}`;
  const commandError = /\b(?:ERR_[A-Z0-9_]+|MODULE_NOT_FOUND|SyntaxError|ReferenceError|TypeError|EAI_AGAIN|ETIMEDOUT|ECONNRESET)\b/.exec(output)?.[0]
    || /^npm (?:err!|error) code (\w+)/im.exec(output)?.[1];
  const moduleError = commandError === "ERR_MODULE_NOT_FOUND" || commandError === "MODULE_NOT_FOUND";
  const missingPackage = moduleError
    ? /Cannot find (?:package|module) ['"]((?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]{0,100})['"]/.exec(output)?.[1]
    : undefined;

  const safeCommand = sanitizeBuildText(command);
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
  const mentioned = new Set();
  for (const match of `${output}\n${safeCommand || ""}`.matchAll(/(?:file:\/\/)?(?:\/app\/|\.\/)?[\w.-]+(?:\/[\w.-]+)*/g)) {
    const file = repairPath(match[0].replace(/^file:\/\//, ""));
    if (files.has(file)) mentioned.add(file);
    else if (file && service && files.has(`${service}/${file}`)) mentioned.add(`${service}/${file}`);
  }

  const manifest = service && `${service}/package.json`;
  if (manifest && files.has(manifest) && (missingPackage || pendingInstalls.length || /Missing script/i.test(output))) mentioned.add(manifest);
  const missingEntry = service === "frontend" && /Could not resolve entry module ["'](?:\.\/)?index\.html["']/i.test(output)
    && !files.has("frontend/index.html") ? "frontend/index.html" : undefined;
  if (missingEntry) mentioned.add(missingEntry);
  const entryCandidates = missingEntry ? [...files].filter(file => /^frontend\/src\/main\.(?:jsx?|tsx?)$/.test(file)).sort() : [];
  const plannedEntries = entryCandidates.filter(file => expected.includes(file));
  const entrySources = plannedEntries.length ? plannedEntries : entryCandidates;

  const missing = missingFiles.map(repairPath).filter(Boolean);
  const relevantFiles = [...new Set([
    ...missing,
    ...mentioned,
    ...(!mentioned.size && !missing.length ? expected.map(repairPath).filter(file => files.has(file)) : []),
  ])].sort();
  const { rootError, details } = verificationErrors(stderr, stdout);
  const detail = (rootError || commandError)?.slice(0, 240);
  const reason = [
    missingFiles.length && `${missingFiles.length} expected file(s) missing`,
    failed && `verification command exited ${exitCode}${detail ? ` (${detail})` : ""}`,
    failed && result.truncated && "command output reached the sandbox capture limit",
  ].filter(Boolean).join(", ");
  const failure = {
    command: failed ? safeCommand : null,
    cwd: "/app",
    exitCode: failed ? exitCode : null,
    stderr, stdout, truncated: Boolean(result?.truncated), reason, missingPackage, service,
    rootError, errorCode: commandError, missingEntry, entrySources,
    viteBuild: /^>\s*vite build\s*$/m.test(stdout),
    missingFiles: [...new Set([...missingFiles, ...(missingEntry ? [missingEntry] : [])])].map(sanitizeBuildText),
    files: relevantFiles,
  };
  const { errorFingerprint, fingerprint } = await failureFingerprint(sandboxId, failure, details);
  failure.errorFingerprint = errorFingerprint;
  failure.progressFingerprint = fingerprint;
  const next = { ...repair, pendingInstalls, failure };
  const repeated = repair.history.includes(fingerprint);
  agentLog.diagnostic("error", "phase_verification_failed", {
    node: "phaseVerification", phaseNumber, missingFiles: failure.missingFiles.length, exitCode, commandError,
    rootError: rootError?.slice(0, 1000), errorFingerprint, progressFingerprint: fingerprint, affectedFiles: relevantFiles,
    ...(plannedServices.length && { missingPackage }),
  });
  if (repair.attempts) logPhaseRepair("phase_repair_verification", repair, {
    result: "failed", exitCode, verificationCommand: safeCommand, cwd: "/app",
    verificationError: rootError?.slice(0, 1000), verificationErrorCode: commandError,
    verificationErrorFingerprint: errorFingerprint, verificationProgressFingerprint: fingerprint,
    verificationAffectedFiles: relevantFiles, repeated,
  });

  const transient = exitCode === 124 || /^(?:EAI_AGAIN|ETIMEDOUT|ECONNRESET)$/.test(commandError || "");
  if ([126, 127].includes(exitCode) || /The required Docker sandbox container is unavailable/.test(output) ||
      (!relevantFiles.length && !transient && !(service && missingPackage))) {
    return stopPhaseRepair(next, `${reason}. No repairable workspace cause was found.`);
  }
  if (repeated) {
    const explanation = rootError ? "The same failure recurred without progress." : "Verification produced no specific error and the repair made no observable progress.";
    return stopPhaseRepair(next, `${reason}. ${explanation}`);
  }
  if (repair.attempts >= MAX_PHASE_REPAIRS) {
    return stopPhaseRepair(next, `${reason}. Repair limit reached after ${repair.attempts} attempts.`);
  }

  const attempts = repair.attempts + 1;
  const message = `Phase ${phaseNumber} repair ${attempts}/${MAX_PHASE_REPAIRS} scheduled. ${reason}.`;
  agentLog.log(message);
  const scheduled = {
    ...next, attempts, history: [...repair.history, fingerprint], transient, status: "pending", message,
    affectedFiles: undefined, modifiedFiles: [], action: undefined,
  };
  logPhaseRepair("phase_repair_started", scheduled, { action: "scheduled", exitCode });
  return {
    phaseRepair: scheduled,
    error: null,
  };
}

export function phaseVerificationRouter(state) {
  if (state.error) return "__end__";
  if (state.phaseRepair?.status === "pending") return "debuggerAgent";
  if (state.phaseRepair?.status === "verified") return "snapshotManager";
  return "patternExtractor";
}
