# DevForge AI

DevForge plans, generates, and verifies application projects using an existing LangGraph workflow. Node.js 22 or newer is required.

## Run the local agent

Copy the settings you need from [.env.example](.env.example) into your untracked `.env`. Use a valid Gemini Developer API key. Select `SANDBOX_PROVIDER=docker` for a local Docker daemon or `SANDBOX_PROVIDER=e2b` with an E2B key. Set `REDIS_URL` to persist checkpoints across invocations.

```bash
npm ci
npm start -- "Build a frontend-only task tracker"
npm start -- --resume <thread-id>
```

## Run the hosted API locally

Configure `SANDBOX_PROVIDER=e2b`, `REDIS_URL`, `E2B_API_KEY`, and `GEMINI_API_KEY` on the server. Leave `E2B_PUBLIC_PREVIEWS` disabled. Launch the API and issue an access token for an approved user:

```bash
npm run start:api
npm run token -- issue approved-user-id
```

The token command prints the bearer token once. The server stores its hash. To revoke a token, pass it on stdin to `npm run token -- revoke`. Keep issued tokens and backend environment files private.

Use the bearer token on `POST /auth/login`, `GET /auth/me`, and all build routes. The build start call returns HTTP 202 with the build ID. The stream accepts `Last-Event-ID` for replay and emits a status event before closing when a build is waiting, interrupted, or finished.

| Method and route | Input or result |
| --- | --- |
| `GET /health` | Process health |
| `POST /build/start` | JSON object with `requirement` |
| `GET /build/history` | Recent builds for the authenticated owner |
| `GET /build/:id/status` | Status and any pending question |
| `GET /build/:id/stream` | Server-Sent Events |
| `POST /build/:id/respond` | JSON object with `questionId` and `answer`. An escalation uses an answer object with `choice` and optional `guidance`. |
| `POST /build/:id/resume` | Resume an interrupted build |
| `POST /build/:id/cancel` | Request cancellation |
| `GET /build/:id/download` | Completed project ZIP |
| `GET /build/:id/preview` | Private preview status and service names |

After a process restart, a lost build lease becomes `interrupted` on the next status, history, or stream request. Resume uses the existing checkpoint and reconnects if the E2B sandbox is still alive. With R2 configured, an expired sandbox can resume from the last successfully saved task. Uncommitted work after that task is retried in a fresh workspace. Generated source files are restored along with the blueprint schema. Database contents from the old sandbox are temporary.

Without `PROJECT_DIR`, completed ZIPs are downloadable while the E2B workspace is retained. If you have a persistent mounted directory, set `PROJECT_DIR` to save ZIPs there while retaining the sandbox only for the temporary preview. On hosts with an ephemeral filesystem, a local path alone does not make downloads durable. Set all four `R2_*` variables to enable durable private ZIP downloads and recovery snapshots. Use an existing private bucket and credentials scoped to that bucket. Set an R2 lifecycle rule for the `devforge/checkpoints/` prefix to limit snapshot retention. Final downloads live under a separate `devforge/projects/` prefix for an independent retention policy.

Run `npm test` in an environment that permits a loopback HTTP listener for the API integration test.

## Install the CLI from the workspace

```bash
cd apps/cli
npm ci
npm link
devforge login --api-url http://127.0.0.1:3000
devforge build "Build a frontend-only task tracker"
```

The package is prepared as `devforge-ai-cli` with the `devforge` executable. It has no default hosted URL until the API is deployed. Login stores the issued access token and server URL in a private user configuration file. Use HTTPS for remote servers.

Use `devforge download <build-id> --output <new-directory>` to extract an archive. The destination must be new. Use `devforge preview <build-id>` to start a loopback-only browser preview. Keep that terminal open during preview. Ctrl+C during a build detaches the CLI from progress, and `devforge cancel <build-id>` requests cancellation.

Run `npm test` in `apps/cli` to exercise project extraction and the client commands. Use `npm pack` in that directory to inspect the package without publishing it.

## Hosted resource limits

By default, DevForge accepts two new builds per user per UTC day, one running build per user, and two running builds globally. Resuming an existing build uses a running slot without consuming a new daily build. HTTP request rate limits apply per authenticated owner.

The sandbox budget reserves the full requested lifetime when a sandbox is allocated, including any preview time. Reservations count against the UTC day of allocation. Early termination releases the sandbox but does not refund its reservation. This conservative policy keeps costs bounded even when a worker stops before reporting usage. Running leases renew automatically. The background cleaner removes orphaned sandboxes after their grace period and lets completed previews remain active until they expire. E2B's timeout is the fallback if the API is offline.

Hosted model calls reserve tokens in Redis before generation, including retries. The worker reconciles reported token usage and retains reservations for requests whose usage is unknown. `MAX_LLM_TOKENS_PER_BUILD` is an application token budget, and `TOKEN_BUDGET` is the existing estimated cost budget. Provider billing and quota controls are configured separately.

Set `BUILDS_ENABLED=false` to stop admitting builds on a server. To pause admissions and new sandbox allocations across all connected API instances without a redeploy, use:

```bash
npm run build-control -- pause
npm run build-control -- resume
```

See [.env.example](.env.example) for command timeouts, project size, task retry limits, and other tunables.
