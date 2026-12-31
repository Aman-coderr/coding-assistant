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

Configure `SANDBOX_PROVIDER=e2b`, `REDIS_URL`, `E2B_API_KEY`, and `GEMINI_API_KEY` on the server. Leave `E2B_PUBLIC_PREVIEWS` disabled. Start the API and create an account from a second terminal.

```bash
npm run start:api
devforge signup --api-url http://127.0.0.1:3000
```

Accounts, hashed tokens, and usage are stored in the existing Redis database. The API creates records as needed, so no migration command is required. Send the issued token as `Authorization: Bearer <token>` on authenticated routes. The stream accepts `Last-Event-ID` for replay and emits a status event before closing when a build is waiting, interrupted, or finished.

| Method and route | Input or result |
| --- | --- |
| `GET /health` | Process health |
| `POST /auth/register` | JSON object with `email` and `password`. Returns HTTP 201 with `owner` and `token`. |
| `POST /auth/login` | JSON object with `email` and `password` returns `owner` and `token`. A bearer access token still returns `owner`. |
| `POST /auth/logout` | Revoke the current account session and return HTTP 204 |
| `GET /auth/me` | Owner and account details, including `emailVerified: false` for registered accounts |
| `GET /auth/session` | Validate the bearer credential |
| `GET /auth/usage` | Today's build allowance, active builds, and tracked usage totals |
| `POST /build/start` | JSON object with `requirement`. Returns HTTP 202 with the build ID. |
| `GET /build/history` | Recent builds for the authenticated owner |
| `GET /build/:id/status` | Status and any pending question |
| `GET /build/:id/stream` | Server-Sent Events |
| `POST /build/:id/respond` | JSON object with `questionId` and `answer`. An escalation uses an answer object with `choice` and optional `guidance`. |
| `POST /build/:id/resume` | Resume an interrupted build |
| `POST /build/:id/cancel` | Request cancellation |
| `GET /build/:id/download` | Completed project ZIP |
| `GET /build/:id/preview` | Private preview status and service names |

After a process restart, a lost build lease becomes `interrupted` on the next status, history, or stream request. Resume uses the existing checkpoint and reconnects if the E2B sandbox is still alive. With R2 configured, an expired sandbox can resume from the last successfully saved task. Uncommitted work after that task is retried in a fresh workspace. Generated source files are restored along with the blueprint schema. Database contents from the old sandbox are temporary.

Without R2 or `PROJECT_DIR`, completed ZIPs are downloadable while the E2B workspace is retained. If you have a persistent mounted directory, set `PROJECT_DIR` to save ZIPs there while retaining the sandbox only for the temporary preview. On hosts with an ephemeral filesystem, a local path alone does not make downloads durable. Set all four `R2_*` variables to enable durable private ZIP downloads and recovery snapshots. Use an existing private bucket and credentials scoped to that bucket. Set an R2 lifecycle rule for the `devforge/checkpoints/` prefix to limit snapshot retention. Final downloads live under a separate `devforge/projects/` prefix for an independent retention policy.

Install both sets of dependencies with `npm ci` and `npm ci --prefix apps/cli`. Run `npm test` and `npm test --prefix apps/cli` in an environment that permits loopback listeners. The authentication and quota tests start a disposable Redis when `redis-server` is on PATH. Set `DEVFORGE_TEST_REDIS_SERVER` to use a different binary.

### Account administration

Run these commands from a trusted machine using the server's `REDIS_URL`. Suspension blocks account authentication and revokes existing sessions. Reactivation permits a new login. Revocation and suspension do not cancel builds that are already running.

```bash
npm run token -- suspend developer@example.com
npm run token -- activate developer@example.com
npm run token -- revoke-sessions developer@example.com
npm run token -- issue approved-user-id
```

Manual access tokens remain valid until revoked. The issue command prints the token once and Redis stores its hash. Pass the token on stdin to `npm run token -- revoke` to revoke it individually.

## Deploy the API to Render

The root [Render Blueprint](render.yaml) defines a single Free Node.js web service. It pins Node.js to the 24.x line, starts the Express API on Render's assigned port, and checks `/health`. Automatic application deploys on Git pushes are disabled. The Blueprint uses your existing Upstash, E2B, and Gemini accounts. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

1. Include `render.yaml` in the Git branch Render will use. In the Render Dashboard, select **New → Blueprint**, connect the repository, and review the plan for the `devforge-api` service.
2. Supply `GEMINI_API_KEY`, `E2B_API_KEY`, and `REDIS_URL` when Render prompts for them. Use the Upstash TCP connection URL with the `rediss://` scheme. The Blueprint selects `gemini-3.5-flash`. Edit its `GEMINI_MODEL` value if your Gemini project uses another model.
3. Apply the Blueprint when ready to create the service. For downloads and workspace recovery across restarts, then add all four `R2_*` variables from [.env.example](.env.example) in the service's **Environment** settings and deploy the updated settings. Leave `PROJECT_DIR` unset on the Free plan.
4. Open `https://<your-service>.onrender.com/health` and confirm it returns `{"status":"ok"}`. Run `curl -i https://<your-service>.onrender.com/auth/session` without credentials. Expect `401 Unauthorized`, which confirms the request reached authentication through HTTPS. Verify that the service uses the actual client IP through your ingress, then test signup, usage, and a build with the [CLI](#install-and-use-the-cli).

If the HTTPS session check returns `403` with `Use HTTPS to access DevForge`, check the running service’s **Environment** settings. The Blueprint sets `TRUST_PROXY_HOPS=1` for the Free web service so Express recognizes HTTPS after Render terminates TLS. Apply that setting to services created manually, save and deploy, then rerun the session check.

Production mode requires HTTPS on authenticated and credential endpoints. Set `TRUST_PROXY_HOPS` to match the number of trusted hops that supply forwarding headers and restrict direct access to the application origin. Verify the setting before opening registration, particularly if the service has another CDN or proxy. Use persistent Redis with eviction disabled for accounts and quota state. [Express proxy settings](https://expressjs.com/guide/behind-proxies/) · [Render TLS](https://render.com/docs/tls)

```bash
devforge signup --api-url https://<your-service>.onrender.com
devforge whoami
devforge usage
```

Render Free services can spin down after 15 minutes without inbound traffic. A cold start can take about a minute. Local files are lost on restart. If a build is interrupted, use `devforge resume <build-id>` after the service wakes. Redis retains checkpoints, and R2 lets supported builds recover source files when the E2B workspace expires. [Render Free service limits](https://render.com/docs/free)

### Enable MongoDB builds on Render

MongoDB builds need `mongosh` and a MongoDB server inside the E2B sandbox. If the build logs show `mongosh_missing`, run `node scripts/build-e2b-mongodb-template.js` from the repository using an `E2B_API_KEY` from the same E2B team as your Render service. The command builds a template derived from `base`, installs MongoDB, and checks that the server answers on `127.0.0.1:27017`. Copy the printed `E2B_TEMPLATE` value into the Render service’s **Environment** settings, save and deploy, then start a new build. [E2B template build documentation](https://docs.e2b.dev/template/quickstart)

## Install and use the CLI

Install the CLI with Node.js 22 or newer.

```bash
npm install -g devforge-ai-cli
devforge signup
devforge build "Build a frontend-only task tracker"
```

Enter an email, a password of at least eight characters, and the password confirmation. Signup signs you in and saves your session. Use `devforge login` with your email and password, `devforge whoami` for account details, `devforge usage` for your build allowance, and `devforge logout` to revoke the session on this device. Email verification and automated password recovery are currently unavailable.

The CLI uses `https://devforge-ai-iqv3.onrender.com` by default. To connect to another service, set `DEVFORGE_API_URL` or pass `--api-url` at signup or login. If you have a manually issued token, use `devforge login --token` or pipe it to `devforge login --token-stdin` in CI. See the [CLI README](apps/cli/README.md) for additional examples.

### Install the CLI from the workspace

```bash
cd apps/cli
npm ci
npm link
devforge signup --api-url http://127.0.0.1:3000
devforge build "Build a frontend-only task tracker"
```

The CLI stores the server URL and bearer credential in `~/.config/devforge/credentials.json` under your home directory and reuses it across terminal restarts. Account sessions expire after 30 days by default. Use HTTPS for remote servers.

Use `devforge download <build-id> --output <new-directory>` to extract an archive. The destination must be new. Use `devforge preview <build-id>` to start a loopback-only browser preview. Keep that terminal open during preview. Ctrl+C during a build detaches the CLI from progress, and `devforge cancel <build-id>` requests cancellation.

The CLI runs directly from JavaScript. In `apps/cli`, run `npm pack --dry-run` to inspect the package or `npm pack` to build the tarball. After verifying the backend, a package maintainer can publish an unused stable version with `npm publish --tag latest` or a prerelease with `npm publish --tag beta`.

## Hosted resource limits

By default, DevForge accepts three registration attempts per IP per hour and five failed login attempts per IP per 15 minutes. It accepts two new builds per user and ten globally per UTC day, with one running build per user and two running globally. Resuming uses a running slot without consuming a new daily build. These limits also apply to manually issued tokens where applicable.

The Render Blueprint sets `DAILY_BUILD_LIMITS_ENABLED=false` during testing. DevForge continues counting new builds and reports the daily quota as disabled in `devforge usage`. Set `DAILY_BUILD_LIMITS_ENABLED=true` and redeploy to enforce the per-account and global daily build quotas again. Builds started earlier that UTC day count toward the restored quotas.

Each sandbox allocation reserves its full requested lifetime, including preview time, against the build's 40-minute default budget and the global 120-minute UTC-day budget. A sandbox defaults to a 20-minute lifetime. Early termination preserves the reservation. Running leases renew automatically. The background cleaner removes orphaned sandboxes after their grace period and lets completed previews remain active until they expire. E2B's timeout is the fallback if the API is offline.

Hosted model calls reserve tokens in Redis before generation, including retries, against a default limit of 120,000 tokens per build and 1,200,000 globally per UTC day. The worker reconciles reported token usage and retains reservations for requests whose usage is unknown. `TOKEN_BUDGET` is the existing estimated cost budget. Provider billing and quota controls are configured separately.

The Render Blueprint sets `LLM_TOKEN_LIMITS_ENABLED=false` during testing. This disables the per-build and global daily token quotas while DevForge continues to track usage. Set `LLM_TOKEN_LIMITS_ENABLED=true` and redeploy to enforce both quotas again. Usage collected during testing counts when enforcement resumes.

Set `BUILDS_ENABLED=false` to stop admitting builds on a server. To pause admissions and new sandbox allocations across all connected API instances without a redeploy, use:

```bash
npm run build-control -- pause
npm run build-control -- resume
```

See [.env.example](.env.example) for command timeouts, project size, task retry limits, and other tunables.
