import { agentLog } from "../utils/agentLog.js";
import { getFileList, getSandboxPath } from "../utils/sandboxManager.js";
import { printTokenSummary } from "../utils/tokenTracker.js";

export async function presentToUserNode(state) {
  agentLog.log("\n" + "🎉".repeat(25));
  agentLog.log("\n  🚀 PROJECT COMPLETE!\n");
  agentLog.log("═".repeat(60));

  // Project info
  agentLog.log(`  App: ${state.clarifiedSpec?.appName || "Unknown"}`);
  agentLog.log(`  Description: ${state.clarifiedSpec?.description || ""}`);

  // Task summary
  const statuses = state.taskStatuses || {};
  const tasks = (state.taskQueue?.phases || []).flatMap(phase => phase.tasks || []);
  const done = tasks.filter(task => statuses[task.taskId] === "done").length;
  const skipped = tasks.filter(task => statuses[task.taskId] === "skipped").length;
  const total = tasks.length;
  agentLog.log(`\n  📋 Tasks completed: ${done}/${total}${skipped ? ` (${skipped} skipped)` : ""}`);

  // Files created
  if (state.sandboxId) {
    try {
      const files = await getFileList(state.sandboxId);
      const codeFiles = files.filter(f =>
        !f.includes("node_modules") && !f.includes(".git") && !f.includes("package-lock")
      );
      agentLog.log(`  📂 Files created: ${codeFiles.length}`);
      codeFiles.forEach(f => agentLog.log(`     ${f}`));

      const sandboxPath = getSandboxPath(state.sandboxId);
      agentLog.log(`\n  📍 Project location: ${sandboxPath}`);
    } catch (e) { /* sandbox might be unavailable */ }
  }

  // Token usage
  printTokenSummary(state.tokenUsage);

  // How to run
  agentLog.log("═".repeat(60));
  agentLog.log("  🏃 HOW TO RUN YOUR APP:\n");

  const deployment = state.deploymentConfig;
  if (deployment?.provider === "e2b") {
    for (const [name, url] of Object.entries(deployment.urls)) {
      if (url) agentLog.log(`  ${name}: ${url} (temporary sandbox preview)`);
    }
  }
  if (state.sandboxId && deployment?.composeCommand) {
    const sandboxPath = getSandboxPath(state.sandboxId);
    const compose = `${deployment.composeCommand} -f ${deployment.filename}`;
    agentLog.log(`  cd "${sandboxPath}"`);
    agentLog.log(`  ${compose} up -d`);
    agentLog.log(`  Frontend: ${deployment.urls.frontend}`);
    if (deployment.urls.backend) agentLog.log(`  Backend:  ${deployment.urls.backend}`);
    agentLog.log(`  To stop: ${compose} down`);
  }

  agentLog.log("═".repeat(60));
  agentLog.log("  ✅ Ready for your review!\n");

  return {
    currentPhase: "done",
    userSatisfied: false,
  };
}
