import { createHash } from "node:crypto";
import { agentContext, agentLog } from "./agentLog.js";
import { executeCommand, readFile, writeFile } from "./sandboxManager.js";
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

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function verificationErrors(stderr, stdout) {
  const lines = `${stderr}\n${stdout}`.split("\n").map(line => line.trim()).filter(line => line
    && !/^(?:[x✗×]\s+)?(?:error:\s*)?build failed(?:\s+in\s+\d|\s+with\s+\d|[.:]?\s*$)/i.test(line)
    && !/^(?:error during build:|at\s|>\s|[✓✔]\s|vite v\S+ building|transforming\b|\d+\s*\||\^+$)/i.test(line));
  const errors = lines.filter(line =>
    /\b(?:\w*error|failed|cannot|could not|not found|not exported|no matching export|missing|unexpected)\b|^(?:file:|npm (?:err!|error))|\.[\w]+(?::\d+|\s+\(\d+:)/i.test(line));
  const normalized = lines.map(line => line
    .replace(/(\.[\w]+):\d+(?::\d+)?\b/g, "$1:#")
    .replace(/\s*\(\d+:\d+\)/g, "")
    .replace(/\s+/g, " "));
  const rootError = errors.find(line => !/^(?:file:|npm (?:err!|error) code\b)/i.test(line)) || errors[0] || lines[0];
  return { rootError, details: [...new Set(normalized)].sort() };
}

export async function failureFingerprint(sandboxId, failure, details) {
  const errorFingerprint = digest([
    failure.command, failure.exitCode, failure.errorCode, failure.files, details,
  ]);
  const contents = await readRepairFiles(sandboxId, failure.files);
  return { errorFingerprint, fingerprint: digest([errorFingerprint, failure.missingFiles, contents]) };
}

export function logPhaseRepair(event, repair, details = {}) {
  agentLog.diagnostic("info", event, {
    phaseNumber: repair.phaseNumber,
    attempt: repair.attempts,
    command: repair.failure?.command,
    rootError: repair.failure?.rootError?.slice(0, 1000),
    errorCode: repair.failure?.errorCode,
    errorFingerprint: repair.failure?.errorFingerprint,
    progressFingerprint: repair.failure?.progressFingerprint,
    affectedFiles: repair.affectedFiles ?? repair.failure?.files ?? [],
    modifiedFiles: repair.modifiedFiles ?? [],
    action: repair.action,
    ...details,
  });
}

export async function repairContext(state, includedFiles = []) {
  const { phaseRepair, currentTask } = state;
  const { phaseNumber, phaseName, tasks = [] } = currentTask.phase;
  const service = phaseRepair.failure.service;
  const manifest = service && `${service}/package.json`;
  const contextPaths = [...(phaseRepair.failure.entrySources || []), manifest].filter(file => file && !includedFiles.includes(file));
  const contextFiles = await readRepairFiles(state.sandboxId, contextPaths);
  return JSON.stringify({
    phase: { phaseNumber, phaseName, tasks: tasks.map(({ taskId, title, filesToCreate }) => ({ taskId, title, filesToCreate })) },
    attempt: phaseRepair.attempts,
    ...phaseRepair.failure,
    contextFiles,
    plannedDependencies: state.blueprint?.dependencies?.[service],
    previousRepair: phaseRepair.lastAction,
  }, null, 2);
}

export async function repairMissingViteEntry(state) {
  const { sandboxId, phaseRepair: repair } = state;
  const file = repair.failure.missingEntry;
  if (file !== "frontend/index.html" || !repair.failure.viteBuild || await readFile(sandboxId, file, { exactPath: true }) !== null) return null;
  const sources = repair.failure.entrySources || [];
  if (sources.length !== 1) return null;
  const [source] = sources;
  const code = await readFile(sandboxId, source, { exactPath: true });
  const root = /document\.getElementById\(\s*['"]([\w-]+)['"]\s*\)/.exec(code || "")?.[1];
  if (!root) return null;

  await writeFile(sandboxId, file, `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>App</title>
  </head>
  <body>
    <div id="${root}"></div>
    <script type="module" src="/${source.slice("frontend/".length)}"></script>
  </body>
</html>
`, { exactPath: true });
  return { affectedFiles: [file], modifiedFiles: [file], action: "create_vite_entry", lastAction: `Created ${file} for ${source}.` };
}

export function dependenciesChanged(before, after) {
  try {
    const previous = JSON.parse(before) || {};
    const next = JSON.parse(after) || {};
    return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"].some(field =>
      digest(Object.entries(previous[field] || {}).sort()) !== digest(Object.entries(next[field] || {}).sort()));
  } catch {
    // Let npm report invalid JSON during verification.
    return true;
  }
}

export async function runPhaseDependencyInstall(sandboxId, service, command) {
  const paths = [`${service}/package.json`, `${service}/package-lock.json`];
  const before = await readRepairFiles(sandboxId, paths);
  const result = await executeCommand(sandboxId, command, 120000);
  agentContext()?.signal?.throwIfAborted();
  const after = await readRepairFiles(sandboxId, paths);
  return {
    ...result,
    affectedFiles: paths,
    modifiedFiles: paths.filter((_, index) => before[index].content !== after[index].content),
  };
}

export function stopPhaseRepair(repair, reason) {
  const message = `Phase ${repair.phaseNumber} verification failed. ${reason}`;
  agentLog.warn(message);
  if (repair.attempts) logPhaseRepair("phase_repair_stopped", repair, { result: "stopped", reason });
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
  const result = await runPhaseDependencyInstall(state.sandboxId, service,
    `cd /app/${service} && npm install --ignore-scripts --no-audit --no-fund ${flag}${dev ? " --include=dev" : ""} -- '${missingPackage}@${version}'`);
  return {
    installs: [...installs, key],
    affectedFiles: result.affectedFiles,
    modifiedFiles: result.modifiedFiles,
    action: "install_missing_package",
    exitCode: result.exitCode,
    lastAction: result.exitCode === 0
      ? `Installed ${missingPackage} in ${service}.`
      : `Installing ${missingPackage} in ${service} exited ${result.exitCode}.\n${sanitizeBuildText(result.stderr || result.stdout || "")}`,
    succeeded: result.exitCode === 0,
  };
}
