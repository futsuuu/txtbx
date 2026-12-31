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
mkdir -p /tmp/txtbx-demo
vp run txtbx -- run --fake --cwd /tmp/txtbx-demo "Inspect this workspace"
vp run txtbx -- inspect --fake --cwd /tmp/txtbx-demo

# start the web UI and daemon together using Pi credentials
# quit Vite with q + Enter or Ctrl-C to stop both
vp run dev
# in a browser, open the loopback URL printed by Vite

# in another terminal, register the root if you haven't already created it in the UI
export TXTBX_DAEMON_URL=http://127.0.0.1:7337
vp run txtbx -- project add "My workspace" "$PWD"
vp run txtbx -- projects
project_id='paste-the-id-from-the-project-list'
vp run txtbx -- run --project "$project_id" "Inspect this workspace"
vp run txtbx -- inspect --project "$project_id"
vp run txtbx -- tasks --project "$project_id"
vp run txtbx -- requests --project "$project_id"
# watch the timeline and live text (Ctrl-C to disconnect)
curl -N "$TXTBX_DAEMON_URL/projects/$project_id/events"
unset TXTBX_DAEMON_URL

# real model (Pi CLI credentials from ~/.pi/agent/auth.json,
# openai/gpt-6.2-sol for both roles by default)
vp run txtbx -- run --cwd "$PWD" --read-only "Inspect this repository"
vp run txtbx -- inspect --cwd "$PWD"
```

Vite starts and stops a daemon on port 7337 and proxies `/api` to it.
Dev state defaults to `$XDG_STATE_HOME/txtbx-dev` (or `~/.local/state/txtbx-dev`).
Register and select a project to use its timeline and composer. Submit an
issue or feature for triage with **Add request**; the task list is read-only.
Use **Refresh projects** to pick up registrations made elsewhere. CLI
`project add` sends absolute roots unchanged and prefixes relative roots
with the client's current directory; the daemon resolves symlinks and `..`.

For a standalone daemon, run `vp run txtbx -- daemon`. Its state defaults to
`$XDG_STATE_HOME/txtbx` (or `~/.local/state/txtbx`). Set `TXTBX_STATE_DIR` to
override either default, or use `--state-dir` for the standalone daemon.
The state directory must not be inside or equal to any registered root.
Only one daemon can own a state directory. If an unclean exit leaves
`daemon.lock`, remove it only after confirming no daemon is using that
state directory. There is no migration from the old daemon database.

The daemon's model, thinking, read-only, fake, and auth settings apply to
all its projects. Both model roles default to `openai/gpt-6.2-sol` and use
`~/.pi/agent/auth.json` by default (override with `--auth-file` or
`TXTBX_PI_AUTH_FILE`). `--model` and `--worker-model` take `provider/modelId`.
`--read-only` restricts worker coding tools to `read` within the project root;
it is not a sandbox.

Without a daemon URL, `run`, `inspect`, `tasks`, `requests`, and `invoke` use
an implicit local project. `--cwd` defaults to the current directory and `--db`
to `<cwd>/.txtbx/state.sqlite`. With a daemon URL (`--daemon-url` or
`TXTBX_DAEMON_URL`), those commands and `abort` require `--project <id>`.
`inspect` does not resume pending work.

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

- `GET /health` — daemon liveness.
- `GET /projects` — list records `{ id, name, root, createdAt }`.
- `POST /projects` — register `{ name, root }` and return the record (`201`).
  Use an absolute directory on the daemon host. Invalid or already registered
  roots return `400`.

All runtime routes are relative to `/projects/<projectId>`. Unknown projects
return `404`; there are no unprefixed runtime routes.

| Method | Routes                                                                                                           |
| ------ | ---------------------------------------------------------------------------------------------------------------- |
| GET    | `/snapshot`, `/requests`, `/tasks`, `/events`, `/timeline`, `/works/<workId>/events`, `/works/<workId>/timeline` |
| POST   | `/run`, `/abort`, `/requests`, `/invoke`, `/approvals/<approvalId>/approve`, `/approvals/<approvalId>/reject`    |

`POST /requests` accepts a nonblank `title` and optional `description` and
`requestId` (an idempotency key). It returns the request record with `201`.
Retrying the same key with the same trimmed title and optional description
returns the current record without creating another. Reusing the key with
different content returns `409`.

See [architecture](docs/architecture.md) for admission and streaming behavior.

## Packages

- `@txtbx/protocol` — contracts and ports. No Pi or OpenUI types.
- `@txtbx/core` — validation for delegated work and worker reports, capability policy.
- `@txtbx/runtime-pi` — Pi Durable adapter and surface gateway.
- `@txtbx/surface-openui` — OpenUI envelope and Query/Mutation translation.
- `@txtbx/cli` — composition root.
- `@txtbx/web` — Solid timeline and OpenUI surface renderer.

Seam design and known limits: [docs/architecture.md](docs/architecture.md).
