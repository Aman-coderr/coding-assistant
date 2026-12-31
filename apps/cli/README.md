# DevForge AI CLI

Use `devforge` to start coding builds, follow progress, answer clarification questions, download source code, and open private previews.

## Install the beta

Node.js 22 or newer is required.

```bash
npm install -g devforge-ai-cli@beta
devforge --version
```

## Sign in

Run `devforge signup` and enter your email, a password of at least eight characters, and the password again to confirm. Passwords are masked. Signup signs you in immediately. Email verification and automated password recovery are currently unavailable.

Run `devforge login` to sign in with email and password. If a command needs authentication and you are at an interactive terminal, it offers to log in, create an account, or use an existing access token. The CLI saves the credential and server URL in a private file under your home directory and reuses it across terminal restarts. Account sessions expire after 30 days by default. `devforge logout` revokes the account session and removes the saved credential.

For an administrator-issued token, run `devforge login --token` or supply it over stdin to `devforge login --token-stdin` in CI. Logging out removes the local copy of a manual access token. An administrator can revoke the token on the server.

The default server is `https://devforge-ai-iqv3.onrender.com`. At signup or login the CLI checks `--api-url`, `DEVFORGE_API_URL`, the previously saved server, and then the default. Use HTTPS for remote servers. HTTP is supported for loopback development.

## Commands

| Command | What it does |
| --- | --- |
| `devforge signup` | Create an account and sign in |
| `devforge login` | Sign in with email and password |
| `devforge logout` | End the saved session on this device |
| `devforge whoami` | Show the account and session status |
| `devforge usage` | Show today's build usage, remaining allowance, and active builds |
| `devforge build "Describe your app"` | Start a build and follow progress. Add `--no-follow` to print the build ID and exit. |
| `devforge status <build-id>` | Show the current status |
| `devforge resume <build-id>` | Reconnect to progress, answer a pending question, or resume an interrupted build when possible |
| `devforge cancel <build-id>` | Request cancellation |
| `devforge history` | List recent builds for your account |
| `devforge download <build-id> --output ./my-app` | Extract the completed project into a new directory |
| `devforge preview <build-id>` | Print a private browser preview URL while the sandbox is still available |
| `devforge --help` / `devforge --version` | Show help or the installed version |

```bash
devforge signup
devforge whoami
devforge usage
devforge build "Build a frontend-only task tracker with browser storage"
devforge history
devforge download YOUR_BUILD_ID --output ./task-tracker
```

Press Ctrl+C to detach from build progress. Use `devforge cancel` to stop the build. Keep the preview command open while using the browser preview. Downloads require a new destination directory.

## Usage limits

The default allowance is two new builds per account per UTC day and one active build per account. The service accepts up to ten new builds daily and two active builds globally by default. Shared sandbox and model token budgets also apply. Your server administrator can configure these limits.
