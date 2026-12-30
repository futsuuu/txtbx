# txtbx

Headless agent harness prototype built on Pi Durable. The orchestrator manages
tasks and delegates work but cannot execute file or shell tools itself. Workers
run in isolated child conversations with an explicit capability subset and
return a structured report. Surfaces are durable artifacts — OpenUI is one
surface format, not part of the core.

## Quick start

```bash
. "$HOME/.config/vite-plus/env"
vp install

# deterministic demo, no credentials or network
vp run txtbx -- run --fake --cwd /tmp/txtbx-demo "Inspect this workspace"
vp run txtbx -- inspect --fake --cwd /tmp/txtbx-demo

# start the web UI and daemon together using Pi credentials
# quit Vite with q + Enter or Ctrl-C to stop both
vp run dev
# open the loopback URL printed by Vite; /api is proxied to 127.0.0.1:7337

# or use the CLI as a client
vp run txtbx -- run --daemon-url http://127.0.0.1:7337 "Inspect this workspace"
TXTBX_DAEMON_URL=http://127.0.0.1:7337 vp run txtbx -- inspect
vp run txtbx -- tasks --daemon-url http://127.0.0.1:7337
# watch the timeline and live text (Ctrl-C to disconnect)
curl -N http://127.0.0.1:7337/events

# real model (Pi CLI credentials from ~/.pi/agent/auth.json,
# openai/gpt-6.2-sol for both roles by default)
vp run txtbx -- run --cwd "$PWD" --read-only "Inspect this repository"
vp run txtbx -- inspect --cwd "$PWD"
```

`vp run dev` uses the same credentials as the CLI (`~/.pi/agent/auth.json`
by default; set `TXTBX_PI_AUTH_FILE` to an absolute path to use another file).
Both roles default to `openai/gpt-6.2-sol`. The daemon runs workers from the
repository root and stores development state in `.txtbx/dev.sqlite`.
Vite starts and stops the daemon with the dev server. Port 7337 must be free.

State otherwise defaults to `<cwd>/.txtbx/state.sqlite` (`--db` to change).
Switching to this version requires a fresh database; there is no migration.
`--model` / `--worker-model` accept `provider/modelId`. `inspect` does not
resume pending work. `--read-only` grants workers only `read`, confined to
the txtbx root; it is not a sandbox.

Add tasks in the web UI or with `POST /tasks`. `txtbx tasks` lists tasks
from the daemon when configured, or from the local database otherwise;
`txtbx inspect` also shows local tasks. Both commands support `--json`.

Run `vp run ready` to build, check, and test the workspace. A build is not
required before starting the CLI or the web dev server.

## Web tests

Run `vp run @txtbx/web#test` for unit and component tests. These do not need
Chromium or a running daemon.

The Vite proxy and native SSE reconnection are tested separately in Vitest
Browser Mode with Playwright. After `vp install`, run from the repo root with
port 7337 free:

```bash
vp exec -F @txtbx/web playwright install chromium
vp run --no-cache @txtbx/web#test:browser
```

To use an existing Chromium binary, run
`CHROME_BIN=/path/to/chromium vp run --no-cache @txtbx/web#test:browser`.
The browser suite starts Vite and a local daemon API fixture; it needs no credentials.

## Daemon API

- `GET /health`, `GET /snapshot` — liveness and inspection (ledger and surface index).
- `POST /run` — submit a prompt. Retrying with the same `requestId` and
  exact prompt reuses the original run, even after restart. If a legacy
  queued run was aborted before its prompt reached the transcript, the
  original text is unavailable: retries return `409` with code
  `legacy_prompt_unavailable` and do not bind the supplied text to that ID.
- `GET /tasks` — list task records.
- `POST /tasks` — create an open task from `{ "title": "…", "description": "…", "requestId": "…" }`
  (description and request ID optional). Returns `201` once the task and its
  notification are durable. Retrying a request ID returns the current task
  record without another notification. If a run fails with a notice still
  queued, submit a new prompt to let the orchestrator pick it up.
- `PATCH /tasks/<id>` — update at least one of `title`, `description`, `status`, or
  `result`, and return the updated record. Status is `open`, `in_progress`,
  `done`, `blocked`, or `cancelled`. Only `done` tasks may have a result;
  moving out of `done` clears it.
- `POST /invoke` — invoke a bound surface tool.
- `POST /abort` — stop the current run and its workers. No request body is
  needed; returns `200` with `{"status":"aborted"}` or `{"status":"idle"}`.
  CLI: `txtbx abort --daemon-url http://127.0.0.1:7337`.
- `GET /events`, `GET /timeline` — live updates and history. See
  [architecture](docs/architecture.md) for worker streams and approvals.

## Packages

- `@txtbx/protocol` — contracts and ports. No Pi or OpenUI types.
- `@txtbx/core` — validation for delegated work and worker reports, capability policy.
- `@txtbx/runtime-pi` — Pi Durable adapter and surface gateway.
- `@txtbx/surface-openui` — OpenUI envelope and Query/Mutation translation.
- `@txtbx/cli` — composition root.
- `@txtbx/web` — Solid timeline and OpenUI surface renderer.

Seam design and known limits: [docs/architecture.md](docs/architecture.md).
