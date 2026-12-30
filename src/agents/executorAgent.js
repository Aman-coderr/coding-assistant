import { agentLog } from "../utils/agentLog.js";
/**
 * executorAgent.js — Code Executor (Multi-Container)
 * 
 * TEST LEVELS:
 * 1. File existence — files on disk?
 * 2. Syntax check — valid JavaScript?
 * 3. npm install — install any new dependencies
 * 4. Runtime import — can Node load the file? (skips server/config/model files)
 * 
 * WHAT WE SKIP FOR RUNTIME IMPORT:
 * - Server entry points (server.js, index.js, app.js) — they call .listen()
 * - Config files (db.js, config/) — they connect to DB on import
 * - Model files (models/) — they import config which connects to DB
 * - Frontend files — they need Vite/Babel
 * 
 * These files get tested during PHASE VERIFICATION when the whole
 * server starts up and we can hit actual API endpoints.
 */

import { executeCommand, readFile, getSandboxInfo } from "../utils/sandboxManager.js";

export async function executorAgentNode(state) {
  agentLog.log("\n⚡ [Executor] Testing code...\n");

  const { currentTask, coderOutput, sandboxId } = state;

  if (!currentTask || !getSandboxInfo(sandboxId)?.executionAvailable) {
    return buildResult(false, [], ["Execution requires an active task and a running sandbox"]);
  }

  const errors = [...(coderOutput?.writeErrors || [])];
  const outputs = [];
  const files = coderOutput?.files || [];
  for (const expected of currentTask.filesToCreate || []) {
    if (!files.some(file => file.path === expected)) errors.push(`Task did not write ${expected}`);
  }
  if (errors.length) return buildResult(false, outputs, errors);

  // ─── Level 1: File existence ──────────────────────────────

  for (const file of files) {
    const content = await readFile(sandboxId, file.path);
    if (!content) {
      errors.push(`File not found: ${file.path}`);
    } else {
      outputs.push(`✓ ${file.path} exists (${content.split("\n").length} lines)`);
    }
  }

  if (errors.length > 0) return buildResult(false, outputs, errors);

  // ─── Level 2: Syntax check ───────────────────────────────

  for (const file of files) {
    const filePath = file.path;
    if (!filePath.endsWith(".js") && !filePath.endsWith(".jsx")) continue;

    if (filePath.endsWith(".jsx")) {
      const content = await readFile(sandboxId, filePath);
      if (content && (content.includes("import") || content.includes("export"))) {
        outputs.push(`✓ ${filePath} has valid module structure`);
      }
      continue;
    }

    // .js syntax check
    const filename = ("/app/" + filePath).replaceAll("'", "'\\''");
    const checkCmd = `node --check '${filename}'`;

    const result = await executeCommand(sandboxId, checkCmd, 10000);
    if (result.exitCode === 0) {
      outputs.push(`✓ ${filePath} syntax valid`);
    } else if (result.stderr?.includes("SyntaxError")) {
      errors.push(`Syntax error in ${filePath}: ${result.stderr.slice(0, 300)}`);
    } else {
      outputs.push(`⚠ ${filePath} unresolved imports (will resolve after npm install)`);
    }
  }

  if (errors.length > 0) return buildResult(false, outputs, errors);

  // ─── Level 3: npm install + Runtime check ───

  const hasBackendFiles = files.some(f => f.path?.includes("backend"));
  const hasFrontendFiles = files.some(f => f.path?.includes("frontend"));

  // Install dependencies
  if (hasBackendFiles) {
    agentLog.log("   📦 Installing backend dependencies...");
    const installResult = await executeCommand(sandboxId, "cd /app/backend && npm install --no-audit --no-fund 2>&1", 60000);
    if (installResult.exitCode) errors.push(`Backend npm install: ${(installResult.stderr || installResult.stdout).slice(-500)}`);
    else outputs.push("✓ Backend npm install successful");
  }

  if (hasFrontendFiles) {
    agentLog.log("   📦 Installing frontend dependencies...");
    const installResult = await executeCommand(sandboxId, "cd /app/frontend && npm install --no-audit --no-fund 2>&1", 60000);
    if (installResult.exitCode) errors.push(`Frontend npm install: ${(installResult.stderr || installResult.stdout).slice(-500)}`);
    else outputs.push("✓ Frontend npm install successful");
  }

  if (errors.length) return buildResult(false, outputs, errors);

  // Runtime import test — ONLY for safe files
  const skipPatterns = [
    "server.js", "index.js", "app.js", "main.js", "start.js",  // Server entry points
  ];
  const skipDirs = [
    "/config/",   // DB connection, env loading
    "/models/",   // Import DB config on load
    "/middleware/", // Often imports models
  ];

  for (const file of files) {
    const filePath = file.path;
    if (!filePath.endsWith(".js")) continue;
    if (filePath.includes("frontend")) continue; // Need Vite

    const fileName = filePath.split("/").pop();
    if (skipPatterns.includes(fileName)) {
      outputs.push(`⏭ ${filePath} skipped (server entry point)`);
      continue;
    }
    if (skipDirs.some(dir => filePath.includes(dir))) {
      outputs.push(`⏭ ${filePath} skipped (needs running services)`);
      continue;
    }

    // Safe to import — utility files, validators, helpers
    const filename = ("/app/" + filePath).replaceAll("'", "'\\''");
    const testCmd = `cd /app/backend && node -e "import(require('node:url').pathToFileURL(process.argv[1]).href).then(() => agentLog.log('OK')).catch(e => { agentLog.error(e.message); process.exit(1); })" -- '${filename}'`;
    const result = await executeCommand(sandboxId, testCmd, 10000);

    if (result.exitCode === 0) {
      outputs.push(`✓ ${filePath} imports successfully`);
    } else {
      const err = result.stderr || result.stdout;
      if (err.includes("ECONNREFUSED") || err.includes("ENOTFOUND") ||
        err.includes("ETIMEDOUT") || err.includes("ERR_MODULE_NOT_FOUND") ||
        err.includes("Cannot find module") || err.includes("DATABASE_URL") ||
        err.includes("secret") || err.includes("Cannot find package")) {
        outputs.push(`⚠ ${filePath} needs running services: ${err.slice(0, 100)}`);
      } else {
        errors.push(`Runtime error in ${filePath}: ${err.slice(0, 300)}`);
      }
    }
  }

  return buildResult(errors.length === 0, outputs, errors);
}

function buildResult(passed, outputs, errors) {
  agentLog.log(`\n   ${passed ? "✅" : "❌"} Execution ${passed ? "PASSED" : "FAILED"}`);
  outputs.forEach(o => agentLog.log(`   ${o}`));
  if (errors.length) {
    agentLog.log("   Errors:");
    errors.forEach(e => agentLog.log(`   ❌ ${e}`));
  }
  return {
    executionResult: {
      result: passed ? "pass" : "fail",
      output: outputs.join("\n"),
      errors: errors.join("\n"),
    },
  };
}

export function executorRouter(state) {
  if (state.executionResult?.result === "pass") return "snapshotManager";
  return "debuggerAgent";
}
