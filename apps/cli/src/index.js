#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { loadCredentials } from "./config.js";
import { authenticate, logout, productionApiUrl, signIn } from "./auth.js";
import { extractArchive } from "./archive.js";
import { followBuild, showStatus } from "./progress.js";
import { openPreview } from "./preview.js";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function prompt(question, { hidden = false } = {}) {
  return new Promise(resolve => {
    if (question) process.stderr.write(question);
    const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stderr;
    const lines = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
    lines.once("SIGINT", () => lines.close());
    lines.once("close", () => {
      if (hidden && process.stdin.isTTY) process.stderr.write("\n");
      resolve(null);
    });
    lines.once("line", line => {
      resolve(line.trim());
      lines.close();
    });
  });
}

const help = `DevForge AI CLI

  devforge signup [--api-url URL]
  devforge login [--api-url URL] [--token | --token-stdin]
  devforge logout
  devforge whoami
  devforge usage
  devforge build "Describe the app" [--no-follow]
  devforge status <build-id>
  devforge resume <build-id> [--no-follow]
  devforge cancel <build-id>
  devforge download <build-id> [--output NEW_DIRECTORY]
  devforge preview <build-id>
  devforge history
  devforge --version

Default API: ${productionApiUrl}
Use DEVFORGE_API_URL or --api-url at signup or login to connect to another server.`;

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      "api-url": { type: "string" },
      "token-stdin": { type: "boolean" },
      token: { type: "boolean" },
      "no-follow": { type: "boolean" },
      output: { type: "string", short: "o" },
    },
    allowPositionals: true,
  });
  const [command, ...args] = positionals;
  if (values.version) return console.log(version);
  if (values.help || !command) return console.log(help);
  if (command === "logout") return logout();
  if (command === "login" || command === "signup") {
    await signIn(command, values, prompt, await loadCredentials());
    return;
  }
  if (!["build", "status", "resume", "cancel", "download", "preview", "history", "whoami", "usage"].includes(command)) {
    throw new Error("Unknown command. Use devforge --help.");
  }
  const api = await authenticate(values, prompt);
  if (command === "whoami") {
    const { email, owner } = await api.json("/auth/me");
    console.log(email ? `Email: ${email}` : `Owner: ${owner}`);
    return console.log("Account status: Active\nSession status: Authenticated");
  }
  if (command === "usage") {
    const { buildsUsedToday, dailyBuildLimit, remainingBuilds, activeBuilds } = await api.json("/auth/usage");
    if (dailyBuildLimit === null) {
      return console.log(`Builds used today: ${buildsUsedToday}\nDaily build limit: disabled\nActive builds: ${activeBuilds}`);
    }
    return console.log(`Builds used today: ${buildsUsedToday}/${dailyBuildLimit}\nRemaining builds: ${remainingBuilds}\nActive builds: ${activeBuilds}`);
  }
  if (command === "history") {
    const { builds } = await api.json("/build/history");
    if (!builds.length) return console.log("No builds yet.");
    return builds.forEach(showStatus);
  }
  if (command === "build") {
    const requirement = args.join(" ").trim() || (process.stdin.isTTY ? await prompt("What should DevForge build? ") : "");
    if (!requirement) throw new Error("Provide a project requirement.");
    const build = await api.json("/build/start", { requirement });
    showStatus(build);
    if (!values["no-follow"]) await followBuild(api, build.id, prompt, build);
    return;
  }
  const [id] = args;
  if (!uuid.test(id || "")) throw new Error("Provide a valid build ID.");
  const route = `/build/${id}`;
  switch (command) {
    case "status":
      return showStatus(await api.json(`${route}/status`));
    case "cancel":
      await api.json(`${route}/cancel`, {});
      return console.log(`Cancellation requested for ${id}.`);
    case "resume": {
      let state = await api.json(`${route}/status`);
      const recoverOnce = state.status === "running";
      if (["queued", "interrupted"].includes(state.status)) {
        try { state = await api.json(`${route}/resume`, {}); }
        catch (error) {
          if (error.status !== 409) throw error;
          state = await api.json(`${route}/status`);
        }
      }
      if (values["no-follow"]) return showStatus(state);
      return followBuild(api, id, prompt, state, { recoverOnce });
    }
    case "download": {
      const destination = values.output || `devforge-${id}`;
      const response = await api.request(`${route}/download`);
      const dir = await extractArchive(response, destination);
      return console.log(`Project extracted to ${dir}`);
    }
    case "preview":
      return openPreview(api, id);
  }
}

main().catch(error => {
  if (error.name === "ExitPromptError") {
    process.exitCode = 130;
    return;
  }
  const message = String(error.message || "Command failed.").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
  console.error(message);
  process.exitCode = 1;
});
