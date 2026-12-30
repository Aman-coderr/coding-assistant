#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { createApi, normalizeApiUrl } from "./api.js";
import { loadCredentials, removeCredentials, saveCredentials } from "./config.js";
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

  devforge login [--api-url URL] [--token-stdin]
  devforge logout
  devforge build "Describe the app" [--no-follow]
  devforge status <build-id>
  devforge resume <build-id> [--no-follow]
  devforge cancel <build-id>
  devforge download <build-id> [--output NEW_DIRECTORY]
  devforge preview <build-id>
  devforge history
  devforge --version

Set DEVFORGE_API_URL or pass --api-url when logging in.`;

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      "api-url": { type: "string" },
      "token-stdin": { type: "boolean" },
      "no-follow": { type: "boolean" },
      output: { type: "string", short: "o" },
    },
    allowPositionals: true,
  });
  const [command, ...args] = positionals;
  if (values.version) return console.log(version);
  if (values.help || !command) return console.log(help);
  if (command === "logout") {
    await removeCredentials();
    return console.log("Logged out on this device.");
  }
  if (command === "login") {
    const previous = await loadCredentials();
    const apiUrl = normalizeApiUrl(values["api-url"] || process.env.DEVFORGE_API_URL || previous?.apiUrl);
    if (!process.stdin.isTTY && !values["token-stdin"]) throw new Error("For non-interactive login, provide the token via --token-stdin.");
    const token = await prompt(values["token-stdin"] ? "" : "DevForge access token: ", { hidden: true });
    if (!token || !/^[\w-]{43}$/.test(token)) throw new Error("Enter a valid DevForge access token.");
    await createApi(apiUrl, token).json("/auth/login", {});
    await saveCredentials(apiUrl, token);
    return console.log("Logged in to DevForge.");
  }
  if (!["build", "status", "resume", "cancel", "download", "preview", "history"].includes(command)) {
    throw new Error("Unknown command. Use devforge --help.");
  }
  const credentials = await loadCredentials();
  if (!credentials?.token) throw new Error("Run devforge login first.");
  const api = createApi(credentials.apiUrl, credentials.token);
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
  const message = String(error.message || "Command failed.").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
  console.error(error.status === 401 ? "Access token rejected. Run devforge login with a valid token." : message);
  process.exitCode = 1;
});
