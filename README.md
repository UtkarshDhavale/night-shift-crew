# Night Shift Crew

An Omega-powered tech-debt crew for the WeMakeDevs Night Shift hackathon. The crew reads open issues from a SonarQube Cloud project, conservatively triages them, and asks Tirion to attempt small fixes in a separate Python repository.

When Tirion changes files, the crew commits and pushes a branch per issue. After local checks pass, it can open a pull request against the configured fork's `main`. It never pushes to or merges `main`, and it never targets the upstream repository.

## Crew workflow

1. **Scout** fetches unresolved issues from the configured SonarQube Cloud project. It retries HTTP 429 and 503 responses with exponential backoff.
2. **Triage** defers issues that look security-sensitive, dependency-policy related, or dependent on repository-specific decisions. It processes at most eight candidates per run.
3. **Fixer** runs Tirion in non-interactive `allow-and-record` mode on a stable per-issue branch. The model ID and provider are configurable.
4. **Verifier** checks changed Python files with `compileall`, runs pytest only when it can do so without API credentials, then opens or reuses a pull request on the fork. It waits for a passing SonarQube quality gate and confirmation that the targeted issue is gone. Failed attempts are retried once.
5. **Reporter** writes a morning report with verified fixes, failed attempts, and issues that need a human.

An issue is reported as a verified fix only when the SonarQube gate passes and the targeted issue is no longer open. A Tirion session that completes without changing files is treated as an unsuccessful attempt; no branch is pushed and no PR is opened.

## Quick start

### Requirements

- Node.js 22.18 or later
- Git and Python 3 in the runtime environment
- A Tirion CLI installation with a configured provider and a usable model
- A SonarQube Cloud project for the fork
- A GitHub token with permission to push branches and open pull requests on that fork

### Configure

1. Copy `.env.example` to `.env` and fill in the values locally. Never commit or print `.env`.
2. Set `TARGET_REPO` to your fork in `owner/repository` form and `TARGET_DIR` to its separate checkout path. Do not point it at the upstream repository.
3. Set `LLM_PROVIDERS` to the Tirion provider profile and `LLM_MODEL` to an exact model ID supported by that provider. For Google, list available IDs with `tirion providers models google`.
4. Keep `TIRION_ALLOWED_DOMAINS` limited to the model API hosts the configured providers need.
5. Use `MAX_ISSUES_PER_RUN=1` for the first smoke run. The normal cap is eight.

The Docker Compose setup reads `.env` into the container and mounts the project at `/workspace`. Start the scheduled loop with:

```sh
docker compose up --build
```

The app runs once at startup and then repeats every `POLL_INTERVAL_MS` (default: one hour). To keep a six-hour evidence run to one issue per cycle:

```sh
MAX_ISSUES_PER_RUN=1 POLL_INTERVAL_MS=3600000 npm start
```

Leave the process and container running for six full hours. Stop it with Ctrl+C afterward. The log and reports are written under `runs/`.

### One-issue smoke test

This command runs one cycle and exits. It uses credentials already configured in the container and does not display them:

```sh
export TIRION_BIN=/home/dev/.local/bin/tirion
LLM_PROVIDERS=google MAX_ISSUES_PER_RUN=1 POLL_INTERVAL_MS=60000 node -e 'require("dotenv").config(); const app=require("./src"); app.runNightShift().catch(e=>{console.error(require("./src/utils").redact(e.message)); process.exitCode=1;});'
```

If Tirion produces a change, the crew pushes its issue branch. The Verifier opens a PR only after local checks pass, then waits for SonarQube. Review every PR manually; the crew never merges.

## Configuration

| Variable | Purpose |
| --- | --- |
| `SONAR_TOKEN` | SonarQube Cloud API access |
| `SONAR_ORG` | SonarQube Cloud organization |
| `SONAR_PROJECT_KEY` | Project key for the fork's SonarQube project |
| `GITHUB_TOKEN` | Push issue branches and open PRs on the fork |
| `TARGET_REPO` | Fork in `owner/repository` form |
| `TARGET_DIR` | Local checkout path for the fork |
| `GEMINI_API_KEY` | Google provider credential passed to Tirion when needed |
| `TIRION_BIN` | Tirion executable path; defaults to `tirion` |
| `TIRION_ALLOWED_DOMAINS` | Comma-separated Tirion network allowlist |
| `LLM_MODEL` | Exact configurable model ID passed to Tirion |
| `LLM_PROVIDERS` | Ordered Tirion provider profile names for fallback |
| `MAX_ISSUES_PER_RUN` | Issue cap from 1 to 8; defaults to 8 |
| `POLL_INTERVAL_MS` | Scheduled loop interval; defaults to 3,600,000 ms |
| `SONAR_POLL_MS` | Initial delay between PR analysis checks |
| `SONAR_MAX_POLLS` | Maximum Sonar analysis checks per PR |

## State and evidence

- Timestamped, redacted activity log: `runs/night-shift.log`
- Morning reports: `runs/morning-report-*.md`
- Omega workflow checkpoints: `runs/state/omega/`
- Durable issue-attempt state: `runs/state/night-shift-state.json`
- Test coverage report: `coverage/lcov.info`

Omega checkpoints completed workflow steps to disk. A step interrupted while its tool is running can be repeated after restart; stable branch names and PR lookup are used to reduce duplicate external work. The pull-the-plug recovery test still needs to be demonstrated before claiming recovery evidence.

## Tests

Run the unit tests and generate lcov coverage with:

```sh
npm test
```
