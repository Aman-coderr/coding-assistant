import { agentLog } from "../utils/agentLog.js";
import { callGemini, makeTokenDelta } from "../utils/gemini.js";

const plannerPrompt = deploymentRule => `You are the Planner Agent in an AI software development team.

ROLE: Senior tech lead who creates the build plan.

GOAL: Break the architecture blueprint into an ordered sequence of coding tasks, 
grouped into phases, with dependency tracking and parallelization flags.

PHASE ORDER FOR APPLICABLE WORK (omit empty phases and number sequentially):
1. "setup" — Project scaffolding, DB connection, models/schemas
2. "middleware" — Auth middleware, error handler, validators, utilities
3. "backend" — API routes (one task per resource/entity)
4. "frontend" — React pages + components (one task per page)
5. "integration" — Wiring frontend to backend, environment configs, final touches

OUTPUT FORMAT (strict JSON):
{
  "phases": [
    {
      "phaseNumber": 1,
      "phaseName": "setup",
      "description": "What this phase accomplishes",
      "tasks": [
        {
          "taskId": "setup-1",
          "title": "Short task title",
          "description": "What exactly to build in this task",
          "filesToCreate": ["backend/src/models/User.js", "backend/src/config/db.js"],
          "filesNeeded": [],
          "acceptanceCriteria": ["DB connects successfully", "User model has all fields"],
          "canParallelize": false,
          "estimatedTokens": 500
        }
      ],
      "verificationCommand": "Command to verify this phase works (e.g., 'node backend/src/config/db.js')"
    }
  ],
  "totalTasks": 15,
  "estimatedTotalTokens": 8000
}

RULES:
- Each task creates 1-3 files max. Small, focused tasks.
- All file paths are relative to the project root, without a leading slash.
- "filesNeeded" lists files this task READS (must already exist from prior tasks).
- "filesToCreate" lists files this task WRITES.
- Tasks within the SAME phase can have canParallelize: true ONLY if their filesNeeded don't overlap.
- Phase 1 tasks are usually sequential (each builds on the last).
- Phase 3 tasks (API routes) are often parallelizable (each route is independent).
- Phase 4 tasks (frontend pages) are often parallelizable.
- Give each task a unique taskId: "phaseName-number" (e.g., "setup-1", "backend-3").
- Include a non-interactive verification command per phase that runs from the project root and exits successfully on pass. Do not start long-running servers.
- For Vite, plan frontend/index.html and its module entry together. Run the complete frontend build only in a phase where the HTML entry and all its transitive source imports have already been created.
- The generated packages use ES modules. For a module-load check, use node --input-type=module -e 'await import("./backend/src/config/db.js")' or the equivalent path for the phase. For a syntax-only check, use node --check. Avoid CommonJS require() in verification commands for generated ES modules.
- estimatedTokens = rough guess of how many output tokens the Coder will need.
${deploymentRule}
- Require only the services in the blueprint; browser-only projects need no server or database tasks.`;

export async function plannerAgentNode(state) {
  agentLog.log("\n📋 [Planner Agent] Creating build plan...\n");

  const { blueprint, clarifiedSpec } = state;

  // Build a concise summary for the LLM (don't send entire blueprint — save tokens)
  const blueprintSummary = {
    databaseType: blueprint.dbSchema?.databaseType,
    tables: blueprint.dbSchema?.tables?.map(t => ({
      name: t.name,
      fieldCount: t.fields?.length,
      foreignKeys: t.foreignKeys?.map(fk => fk.references),
    })),
    apiEndpoints: blueprint.apiEndpoints?.map(e => ({
      method: e.method,
      path: e.path,
      relatedTable: e.relatedTable,
      requiresAuth: e.requiresAuth,
    })),
    frontendPages: blueprint.frontendPages?.map(p => ({
      name: p.name,
      route: p.route,
      componentCount: p.components?.length,
    })),
    folderStructure: blueprint.folderStructure,
    backendDeps: Object.keys(blueprint.dependencies?.backend?.dependencies || {}),
    frontendDeps: Object.keys(blueprint.dependencies?.frontend?.dependencies || {}),
  };

  const result = await callGemini({
    systemPrompt: plannerPrompt(process.env.SANDBOX_PROVIDER === "e2b"
      ? "- For E2B, plan only services required by the blueprint. Use backend/src/index.js as the npm start entry point, with the backend listening on 0.0.0.0:5000 and npm run dev for the frontend on port 5173. Verify with Node/npm commands inside /app; do not require Docker."
      : "- In the integration phase, include a task to create compose.yaml and backend/frontend Dockerfiles. Include only the services in the blueprint, named backend, frontend, and db where applicable. Publish application HTTP ports. In full-stack builds pass DATABASE_URL and VITE_API_URL through Compose, with VITE_API_URL as a frontend build argument."),
    userPrompt: `App: ${clarifiedSpec.appName}\n\nBlueprint Summary:\n${JSON.stringify(blueprintSummary, null, 2)}\n\nSpec:\n${JSON.stringify(clarifiedSpec, null, 2)}`,
    agentName: "plannerAgent",
    currentCost: state.tokenUsage?.estimatedCost || 0,
    tokenBudget: state.tokenBudget,
  });

  const plan = result.parsed;
  const problem = validatePlan(plan, blueprint);
  if (problem) return {
    error: `Invalid build plan: ${problem}`,
    tokenUsage: makeTokenDelta("plannerAgent", result.tokens),
  };

  // Display summary
  agentLog.log(`   📦 Total phases: ${plan.phases?.length || 0}`);
  agentLog.log(`   📝 Total tasks: ${plan.totalTasks || "?"}`);
  agentLog.log(`   💰 Estimated tokens: ${plan.estimatedTotalTokens || "?"}`);
  agentLog.log("");

  if (plan.phases) {
    for (const phase of plan.phases) {
      const parallelCount = phase.tasks?.filter(t => t.canParallelize).length || 0;
      agentLog.log(`   Phase ${phase.phaseNumber}: ${phase.phaseName} — ${phase.tasks?.length || 0} tasks (${parallelCount} parallelizable)`);
      phase.tasks?.forEach(t => {
        agentLog.log(`     ${t.canParallelize ? "∥" : "→"} ${t.taskId}: ${t.title} (${t.filesToCreate?.length || 0} files)`);
      });
    }
  }

  return {
    taskQueue: plan,
    currentPhaseIndex: 0,
    currentTaskIndex: 0,
    tokenUsage: makeTokenDelta("plannerAgent", result.tokens),
    currentPhase: "sandbox",
  };
}

export function validatePlan(plan, blueprint) {
  if (!Array.isArray(plan?.phases) || !plan.phases.length) return "no phases";
  const taskIds = new Set();
  const tasks = plan.phases.flatMap(phase => Array.isArray(phase.tasks) ? phase.tasks : []);
  const outputs = new Set(tasks.flatMap(task => task.filesToCreate || []));
  const ready = new Set([".gitignore"]);
  for (const service of ["backend", "frontend"]) {
    if (blueprint.dependencies?.[service]) ready.add(`${service}/package.json`);
  }
  for (const [index, phase] of plan.phases.entries()) {
    if (phase.phaseNumber !== index + 1 || !Array.isArray(phase.tasks) || !phase.tasks.length) {
      return "phases must be numbered in order and contain tasks";
    }
    for (const task of phase.tasks) {
      if (!task.taskId || taskIds.has(task.taskId)) return `missing or duplicate task ID: ${task.taskId}`;
      if (!Array.isArray(task.filesToCreate) || !task.filesToCreate.length) return `${task.taskId} has no output files`;
      const missing = (task.filesNeeded || []).find(file => outputs.has(file) && !ready.has(file));
      if (missing) return `${task.taskId} needs ${missing} before it is created`;
      if (!blueprint.dependencies?.backend && task.filesToCreate.some(file => file.startsWith("backend/"))) {
        return `${task.taskId} adds backend files to a project without a backend`;
      }
      taskIds.add(task.taskId);
      for (const file of task.filesToCreate) ready.add(file);
    }
  }
  return null;
}
