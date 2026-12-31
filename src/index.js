import { createAgentRunner, normalizeAnswer } from "./agentRunner.js";
/**
 * index.js — Main Entry Point
 * 
 * Run: node src/index.js "Build me a todo app with user authentication"
 * Or:  node src/index.js   (will prompt you for the requirement)
 * 
 * WHAT HAPPENS:
 * 1. Initializes Gemini client
 * 2. Creates LangGraph with checkpointer
 * 3. Takes your requirement
 * 4. Runs the PM Agent flow:
 *    - PM asks questions (if needed)
 *    - You answer
 *    - PM generates final spec
 * 5. Outputs the clarified spec as JSON
 * 
 * PHASE 1 TEST:
 * You should see the PM Agent ask you 3-8 questions,
 * then after your answers, generate a complete project spec.
 */

import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { destroySandbox, e2bSettings, exportProject, limitPreviewLifetime } from "./utils/e2bSandbox.js";
import * as readline from "readline";
import { initGemini } from "./utils/gemini.js";
import { printTokenSummary } from "./utils/tokenTracker.js";
import { buildGraph, createCheckpointer } from "./config/graph.js";

// ─── HELPERS ────────────────────────────────────────────────

function askUser(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.once("close", () => resolve(null));
    rl.question(question, (answer) => {
      resolve(answer.trim());
      rl.close();
    });
  });
}

function printBanner() {
  console.log("");
  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║                                                          ║");
  console.log("║    🤖  AI DEV TEAM — Multi-Agent Development System     ║");
  console.log("║                                                          ║");
  console.log("║    Phase 4: Full Dev Loop — AI Writes Code!             ║");
  console.log("║    By: Coder Army × Claude                               ║");
  console.log("║                                                          ║");
  console.log("╚══════════════════════════════════════════════════════════╝");
  console.log("");
}

function printSpec(spec) {
  console.log("\n" + "═".repeat(60));
  console.log("  📋 FINAL PROJECT SPECIFICATION");
  console.log("═".repeat(60));
  console.log(JSON.stringify(spec, null, 2));
  console.log("═".repeat(60));
}

function printBlueprint(blueprint, validation) {
  console.log("\n" + "═".repeat(60));
  console.log("  🏗️  ARCHITECTURE BLUEPRINT");
  console.log("═".repeat(60));

  if (blueprint.entities?.length) {
    console.log(`\n  📦 Entities (${blueprint.entities.length}):`);
    blueprint.entities.forEach(e => {
      console.log(`     • ${e.name} — ${e.description || ""}`);
    });
  }

  if (blueprint.dbSchema?.tables?.length) {
    console.log(`\n  🗄️  Database: ${blueprint.dbSchema.databaseType} (${blueprint.dbSchema.tables.length} tables)`);
    blueprint.dbSchema.tables.forEach(t => {
      console.log(`     • ${t.name} (${t.fields?.length || 0} fields)`);
    });
  }

  if (blueprint.apiEndpoints?.length) {
    console.log(`\n  🔌 API Endpoints (${blueprint.apiEndpoints.length}):`);
    blueprint.apiEndpoints.forEach(e => {
      const lock = e.requiresAuth ? "🔒" : "  ";
      console.log(`     ${lock} ${e.method?.padEnd(7)} ${e.path}`);
    });
  }

  if (blueprint.frontendPages?.length) {
    console.log(`\n  🖥️  Frontend Pages (${blueprint.frontendPages.length}):`);
    blueprint.frontendPages.forEach(p => {
      console.log(`     • ${p.route?.padEnd(20)} ${p.name}`);
    });
  }

  if (blueprint.folderStructure) {
    console.log(`\n  📁 Folder Structure:`);
    const lines = typeof blueprint.folderStructure === "string"
      ? blueprint.folderStructure.split("\n")
      : [JSON.stringify(blueprint.folderStructure)];
    lines.slice(0, 25).forEach(l => console.log(`     ${l}`));
    if (lines.length > 25) console.log(`     ... (${lines.length - 25} more lines)`);
  }

  if (validation) {
    console.log(`\n  ✅ Validation: ${validation.isValid ? "PASSED" : "FAILED"} (${validation.validationCycles} cycles)`);
    if (validation.issues?.length) {
      validation.issues.forEach(i => {
        console.log(`     ${i.severity === "error" ? "❌" : "⚠️"} ${i.message}`);
      });
    }
  }

  console.log("\n" + "═".repeat(60));
  console.log("\n  ✅ Phase 2 complete! This blueprint will be passed to the");
  console.log("     Planner Agent in Phase 3.\n");
}

// ─── MAIN ───────────────────────────────────────────────────

async function main() {
  e2bSettings();
  printBanner();

  // 1. Initialize Gemini
  try {
    initGemini(process.env.GEMINI_API_KEY);
    console.log(`✅ Gemini initialized (model: ${process.env.GEMINI_MODEL || "gemini-2.5-flash"})`);
  } catch (error) {
    console.error(`❌ ${error.message}`);
    console.error("   Create a .env file with GEMINI_API_KEY=your_key");
    process.exit(1);
  }

  // 2. Create checkpointer
  const checkpointer = await createCheckpointer();

  try {
    await run(checkpointer);
  } finally {
    await checkpointer.end?.();
  }
}

async function run(checkpointer) {
  // 3. Build graph
  const graph = buildGraph({ checkpointer });

  // 4. Check for --resume flag
  const args = process.argv.slice(2);
  const resumeIndex = args.indexOf("--resume");
  let isResume = false;
  let threadId;
  let requirement;

  if (resumeIndex !== -1) {
    // Resume mode: node src/index.js --resume <thread-id>
    threadId = args[resumeIndex + 1];
    if (!/^[a-z0-9-]{1,255}$/.test(threadId || "")) {
      console.log("  ❌ Usage: node src/index.js --resume <thread-id>");
      console.log("  Thread IDs are printed when you start a project.");
      process.exitCode = 1;
      return;
    }
    isResume = true;
    requirement = ""; // Not needed — state already has it
    console.log(`  🔄 RESUMING thread: ${threadId}\n`);
    console.log("─".repeat(60));
  } else {
    // New project
    requirement = args.join(" ");

    if (!requirement) {
      console.log("  What do you want to build?\n");
      console.log("  Examples:");
      console.log('  - "Build a todo app with categories and due dates"');
      console.log('  - "Create an e-commerce store with admin panel"');
      console.log('  - "Build a blog platform with comments and tags"\n');
      requirement = await askUser("  Your idea: ");
    }

    if (!requirement) {
      console.log("  No requirement provided. Exiting.");
      return;
    }

    threadId = `project-${randomUUID()}`;
    console.log(`\n  📝 Requirement: "${requirement}"`);
    console.log(`  🧵 Thread ID: ${threadId}  (save this to resume if needed)\n`);
    console.log("─".repeat(60));
  }

  // 5. Run the graph and answer existing clarification prompts.
  const runner = createAgentRunner(graph);
  try {
    if (isResume) {
      const checkpoint = await runner.checkpoint(threadId);
      if (!checkpoint.values.userRequirement) throw new Error(`No checkpoint found for thread ${threadId}`);
      if (!checkpoint.next.length) {
        if (checkpoint.values.error) throw new Error(checkpoint.values.error);
        console.log("This thread has already finished.");
        return;
      }
    }
    const args = { threadId, requirement, tokenBudget: Number(process.env.TOKEN_BUDGET || "2"), logger: console };
    let result = await runner.run(args);
    while (result.question) {
      const question = result.question;
      console.log(question.questions.join("\n"));
      let answer;
      if (question.kind === "escalation") {
        const choice = await askUser("Choose guide, skip, or simplify: ");
        if (choice === null) return;
        const guidance = choice === "guide" ? await askUser("Your guidance: ") : undefined;
        if (guidance === null) return;
        answer = { choice, guidance };
      } else {
        answer = await askUser("Your answers: ");
        if (answer === null) return;
      }
      const normalized = normalizeAnswer(question, answer);
      if (normalized === null) {
        console.log("Please enter a valid answer.");
        continue;
      }
      result = await runner.run({ ...args, response: { id: question.id, answer: normalized } });
    }
    if (result.interrupted) throw new Error(result.interrupted);
    const finalState = result.state;
    if (finalState.error) {
      if (finalState.sandboxMetadata?.provider === "e2b" && finalState.phaseRepair?.status !== "failed") {
        await destroySandbox(finalState.sandboxId).catch(() => console.warn("Sandbox cleanup deferred to E2B expiration"));
      }
      throw new Error(finalState.error);
    }
    if (finalState.sandboxMetadata?.provider === "e2b") {
      const exportDir = path.resolve(process.env.SANDBOX_DIR || "sandboxes");
      const archive = path.join(exportDir, `${finalState.sandboxId}.zip`);
      try {
        await mkdir(exportDir, { recursive: true });
        await writeFile(archive, await exportProject(finalState.sandboxId), { flag: "wx", mode: 0o600 });
        console.log(`  Project ZIP saved to ${archive}`);
      } finally {
        if (finalState.deploymentConfig?.public) {
          await limitPreviewLifetime(finalState.sandboxId);
        } else {
          await destroySandbox(finalState.sandboxId);
        }
      }
    }

    // 6. Display results
    if (finalState.clarifiedSpec) {
      printSpec(finalState.clarifiedSpec);
    }

    if (finalState.blueprint?.entities?.length) {
      printBlueprint(finalState.blueprint, finalState.blueprintValidation);
    }

    // Phase 3 output: Task Queue
    if (finalState.taskQueue?.phases?.length) {
      console.log("\n" + "═".repeat(60));
      console.log("  📋 BUILD PLAN");
      console.log("═".repeat(60));
      for (const phase of finalState.taskQueue.phases) {
        console.log(`\n  Phase ${phase.phaseNumber}: ${phase.phaseName} (${phase.tasks?.length || 0} tasks)`);
        phase.tasks?.forEach(t => {
          const icon = t.canParallelize ? "∥" : "→";
          console.log(`    ${icon} ${t.taskId}: ${t.title}`);
          t.filesToCreate?.forEach(f => console.log(`      📄 ${f}`));
        });
      }
      console.log("═".repeat(60));
    }

    // Phase 3 output: Sandbox
    if (finalState.sandboxId && finalState.sandboxMetadata?.provider !== "e2b") {
      console.log(`\n  📦 Sandbox: ${finalState.sandboxId}`);
      console.log(`  🏥 Healthy: ${finalState.sandboxHealthy ? "✅ Yes" : "❌ No"}`);

      // Show files in sandbox
      try {
        const { getFileList } = await import("./utils/sandboxManager.js");
        const files = await getFileList(finalState.sandboxId);
        console.log(`  📂 Files created: ${files.length}`);
        files.slice(0, 15).forEach(f => console.log(`     ${f}`));
        if (files.length > 15) console.log(`     ... and ${files.length - 15} more`);
      } catch (e) { /* sandbox may be cleaned up */ }
    }

    if (!finalState.clarifiedSpec && !finalState.blueprint?.entities?.length) {
      console.log("\n  ⚠️ No output generated.");
    }

    console.log(finalState.sandboxMetadata?.provider === "e2b"
      ? "\n  ✅ Done! Your generated project is in the downloaded ZIP.\n"
      : "\n  ✅ Done! Check the sandbox for your generated project.\n");

    // 7. Token usage summary
    printTokenSummary(finalState.tokenUsage);

  } catch (error) {
    if (error.message?.includes("TOKEN_BUDGET_EXCEEDED")) {
      console.error("\n  💰 Token budget exceeded! Increase TOKEN_BUDGET in .env");
    } else {
      console.error("\n  ❌ Error:", error.message);
      if (process.env.DEBUG) {
        console.error(error.stack);
      }
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
