import { ResourceLimitError } from "../src/utils/resourcePolicy.js";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Annotation, END, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { createAgentRunner } from "../src/agentRunner.js";
import { createApp, hashToken } from "../src/api/app.js";
import { createBuildService } from "../src/api/buildService.js";
import { humanInputNode } from "../src/nodes/humanInput.js";

function graphRunner() {
  const annotation = Annotation.Root({
    userRequirement: Annotation(),
    tokenBudget: Annotation(),
    pmQuestions: Annotation(),
    pmConversation: Annotation(),
    pmStatus: Annotation(),
    currentPhase: Annotation(),
  });
  const graph = new StateGraph(annotation)
    .addNode("prepare", () => ({ pmQuestions: ["What title should I use?"] }))
    .addNode("humanInput", humanInputNode)
    .addNode("finish", () => ({ currentPhase: "done" }))
    .addEdge(START, "prepare")
    .addEdge("prepare", "humanInput")
    .addEdge("humanInput", "finish")
    .addEdge("finish", END)
    .compile({ checkpointer: new MemorySaver() });
  return createAgentRunner(graph);
}

function testStore(tokens) {
  const records = new Map();
  const leases = new Map();
  const events = new Map();
  const cancelled = new Set();
  const daily = new Map();
  return {
    async admit(build, token, fresh) {
      if (fresh && (daily.get(build.owner) || 0) >= 2) throw new ResourceLimitError("Daily build limit", 3600);
      if (!await this.acquire(build.id, token)) return false;
      if (fresh) {
        records.set(build.id, build);
        daily.set(build.owner, (daily.get(build.owner) || 0) + 1);
      }
      return true;
    },
    async allowRequest() { return 0; },
    async poll(id, cursor) { return { build: records.get(id), events: await this.eventsAfter(id, cursor) }; },
    async get(id) { return records.get(id); },
    async reconcile(id) { return records.get(id); },
    async history(owner) { return [...records.values()].filter(build => build.owner === owner); },
    async tokenIdentity(hash) {
      const owner = tokens.get(hash);
      return owner ? { owner, email: null, session: false } : null;
    },
    async acquire(id, token) {
      if (leases.has(id)) return false;
      leases.set(id, token);
      return true;
    },
    async release(id, token) { if (leases.get(id) === token) leases.delete(id); },
    async renew(id, token) { return leases.get(id) === token; },
    async save(id, token, build, event, rejectCancel) {
      if (leases.get(id) !== token) return 0;
      if (rejectCancel && cancelled.has(id)) return -1;
      if (build) records.set(id, build);
      const previous = events.get(id) || [];
      events.set(id, [...previous, { ...event, id: previous.length + 1, buildId: id }]);
      return 1;
    },
    async requestCancel(id) {
      if (["completed", "cancelled", "failed"].includes(records.get(id)?.status)) return false;
      cancelled.add(id);
      return true;
    },
    async cancelRequested(id) { return cancelled.has(id); },
    async eventsAfter(id, cursor) { return (events.get(id) || []).filter(event => event.id > cursor); },
  };
}

test("the public session check detects missing HTTPS proxy trust even when health passes", async t => {
  for (const trustProxyHops of [0, 1]) {
    const server = createApp({ requireHttps: true, trustProxyHops }).listen(0, "127.0.0.1");
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise(resolve => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.equal((await fetch(`${url}/auth/session`)).status, 403);
    const response = await fetch(`${url}/auth/session`, { headers: { "x-forwarded-proto": "https" } });
    assert.equal(response.status, trustProxyHops === 0 ? 403 : 401);
  }
});

test("hosted API isolates builds and resumes the same checkpoint through SSE clarification", async t => {
  const runner = graphRunner();
  const token = randomBytes(32).toString("base64url");
  const otherToken = randomBytes(32).toString("base64url");
  const tokens = new Map([[hashToken(token), "owner"], [hashToken(otherToken), "other"]]);
  const store = testStore(tokens);
  const upstream = createServer((req, res) => {
    assert.equal(req.headers["e2b-traffic-access-token"], "sandbox-only");
    assert.equal(req.headers.authorization, "Bearer app-user");
    assert.equal(req.url, "/api/notes?limit=1");
    res.end("note");
  }).listen(0, "127.0.0.1");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  await new Promise(resolve => upstream.once("listening", resolve));
  const projects = {
    async complete() { return { storage: "fixture" }; },
    async download() { return Buffer.from("PK fixture"); },
    preview() { return { access: "private", temporary: true, services: ["backend", "frontend"] }; },
    async previewTarget() {
      return { url: `http://127.0.0.1:${upstream.address().port}`, token: "sandbox-only" };
    },
    async cleanup() {},
  };
  const service = createBuildService({ store, runner, projects, tokenBudget: 2, timeoutMs: 2000 });
  const server = createApp({ store, service, projects, pollMs: 10 }).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (route, body, key = token, headers = {}) => fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(3000),
  });

  assert.equal((await request("/build/history", undefined, "invalid")).status, 401);
  assert.equal((await request("/auth/login", {})).status, 200);
  const started = await request("/build/start", { requirement: "Build a fixture" });
  assert.equal(started.status, 202);
  const { id } = await started.json();
  assert.equal((await request(`/build/${id}/status`, undefined, otherToken)).status, 404);
  assert.deepEqual(await (await request("/build/history", undefined, otherToken)).json(), { builds: [] });

  const first = await (await request(`/build/${id}/stream`)).text();
  assert.match(first, /event: question_required/);
  assert.match(first, /event: agent_started/);
  const status = await (await request(`/build/${id}/status`)).json();
  assert.equal(status.status, "waiting");
  assert.equal((await request(`/build/${id}/respond`, { questionId: "wrong", answer: "Demo" })).status, 409);
  const cursor = [...first.matchAll(/^id: (\d+)$/gm)].at(-1)[1];
  assert.equal((await request(`/build/${id}/respond`, { questionId: status.question.id, answer: "Demo" })).status, 202);
  const replay = await (await request(`/build/${id}/stream`, undefined, token, { "Last-Event-ID": cursor })).text();
  assert.match(replay, /event: build_completed/);
  assert.doesNotMatch(replay, /event: question_required/);
  assert.equal((await runner.checkpoint(id)).values.pmConversation[0].answers, "Demo");
  assert.match(await (await request(`/build/${id}/download`)).text(), /^PK/);
  assert.equal((await request(`/build/${id}/preview`, undefined, otherToken)).status, 404);
  const previewPath = `/build/${id}/preview/content/backend/api/notes?limit=1`;
  assert.equal((await request(previewPath, undefined, otherToken)).status, 404);
  assert.equal(await (await request(previewPath, undefined, token, { "x-devforge-app-authorization": "Bearer app-user" })).text(), "note");

  const other = await (await request("/build/start", { requirement: "Cancel me" })).json();
  await (await request(`/build/${other.id}/stream`)).text();
  assert.equal((await request(`/build/${other.id}/cancel`, {})).status, 202);
  assert.match(await (await request(`/build/${other.id}/stream`)).text(), /event: build_cancelled/);
  const denied = await request("/build/start", { requirement: "Over quota" });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get("retry-after"), "3600");
  tokens.delete(hashToken(token));
  assert.equal((await request("/auth/me")).status, 401);
});
