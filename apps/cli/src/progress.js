import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const active = new Set(["queued", "running"]);
const clean = value => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");

export function showStatus(build) {
  console.log(`${clean(build.id)}  ${clean(build.status)}${build.message ? `  ${clean(build.message)}` : ""}`);
}

function display(event) {
  if (event.type === "agent_started") process.stdout.write(`  → ${clean(event.agent)}\n`);
  if (event.type === "task_started") console.log(`  Task ${clean(event.taskId)}`);
  if (event.type === "task_completed") console.log(`  Done ${clean(event.taskId)}`);
  if (event.type === "terminal_output" && event.message) console.log(clean(event.message));
  if (["sandbox_ready", "task_failed", "phase_repair"].includes(event.type) && event.message) console.log(`  ${clean(event.message)}`);
}

async function readStream(api, route, cursor, onEvent) {
  const controller = new AbortController();
  let timer;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 45000);
  };
  touch();
  try {
    const response = await api.request(route, {
      headers: { accept: "text/event-stream", "last-event-id": String(cursor) },
      signal: controller.signal,
    });
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      throw new Error("Server did not return a build event stream.");
    }
    const lines = createInterface({ input: Readable.fromWeb(response.body), crlfDelay: Infinity });
    let data = [];
    let eventId;
    try {
      for await (const line of lines) {
        touch();
        if (!line) {
          if (data.length) onEvent(eventId, JSON.parse(data.join("\n")));
          data = [];
          eventId = undefined;
        } else if (line.startsWith("id:")) {
          const id = line.slice(3).trim();
          if (/^\d{1,15}$/.test(id)) eventId = Number(id);
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
    } finally {
      lines.close();
      controller.abort();
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function followBuild(api, id, prompt, initial, { recoverOnce = false } = {}) {
  const endpoint = `/build/${id}`;
  let state = initial;
  let cursor = 0;
  let reconnects = 0;
  for (;;) {
    if (!state) {
      try {
        state = await api.json(`${endpoint}/status`);
      } catch (error) {
        if ((!error.retryable && error.status < 500) || ++reconnects > 6) throw error;
        await delay(Math.min(1000 * reconnects, 5000));
        continue;
      }
    }
    if (state.status === "waiting") {
      if (!process.stdin.isTTY || !state.question) {
        showStatus(state);
        console.log(`Use devforge resume ${id} in a terminal to answer.`);
        return state;
      }
      const question = state.question;
      for (const text of question.questions) console.log(clean(text));
      let answer;
      if (question.kind === "escalation") {
        const choice = await prompt("Choose guide, skip, or simplify: ");
        if (choice === null) return state;
        if (!question.choices?.includes(choice)) {
          console.log("Choose one of the listed options.");
          continue;
        }
        const guidance = choice === "guide" ? await prompt("Guidance: ") : undefined;
        if (guidance === null) return state;
        if (choice === "guide" && !guidance) continue;
        answer = { choice, guidance };
      } else {
        answer = await prompt("Answer: ");
        if (answer === null) return state;
        if (!answer) continue;
      }
      try {
        state = await api.json(`${endpoint}/respond`, { questionId: question.id, answer });
      } catch (error) {
        if (error.status !== 409) throw error;
        state = undefined;
        await delay(350);
      }
      continue;
    }
    if (state.status === "interrupted" && recoverOnce) {
      recoverOnce = false;
      try { state = await api.json(`${endpoint}/resume`, {}); }
      catch (error) {
        if (error.status !== 409) throw error;
        state = undefined;
      }
      continue;
    }
    if (!active.has(state.status)) {
      showStatus(state);
      if (state.status === "completed" && state.downloadAvailable) console.log(`Download with devforge download ${id}`);
      if (state.preview?.access === "private") console.log(`Open a temporary preview with devforge preview ${id}`);
      if (state.status === "interrupted") console.log(`Resume with devforge resume ${id}`);
      if (["failed", "cancelled"].includes(state.status)) process.exitCode = 1;
      return state;
    }
    const before = cursor;
    try {
      await readStream(api, `${endpoint}/stream`, cursor, (id, event) => {
        if (id === undefined || id <= cursor) return;
        cursor = id;
        display(event);
      });
    } catch (error) {
      if (error.status && error.status < 500) throw error;
    }
    if (cursor > before) reconnects = 0;
    if (++reconnects > 6) throw new Error(`Progress stream unavailable. Reconnect with devforge resume ${id}.`);
    state = undefined;
    if (reconnects > 1) await delay(Math.min(750 * reconnects, 5000));
  }
}
