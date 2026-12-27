# txtbx

Headless agent harness prototype built on Pi Durable. The coordinator routes
work but cannot execute file or shell tools itself; workers run in isolated
child conversations with an explicit capability subset and return a structured
report. Surfaces are durable artifacts — OpenUI is one surface format, not
part of the core.

## Quick start

```bash
. "$HOME/.config/vite-plus/env"
vp install
vp run ready

# deterministic demo, no credentials or network
vp run txtbx -- run --fake --cwd /tmp/txtbx-demo "Inspect this workspace"
vp run txtbx -- inspect --fake --cwd /tmp/txtbx-demo

# shared runtime (start in one terminal, use from another)
vp run txtbx -- daemon --fake --cwd /tmp/txtbx-daemon
vp run txtbx -- run --daemon-url http://127.0.0.1:7337 "Inspect this workspace"
TXTBX_DAEMON_URL=http://127.0.0.1:7337 vp run txtbx -- inspect
# watch the timeline and live text (Ctrl-C to disconnect)
curl -N http://127.0.0.1:7337/events

# real model (Pi CLI credentials from ~/.pi/agent/auth.json,
# openai/gpt-6.2-sol for both roles by default)
vp run txtbx -- run --cwd "$PWD" --read-only "Inspect this repository"
vp run txtbx -- inspect --cwd "$PWD"
```

State defaults to `<cwd>/.txtbx/state.sqlite` (`--db` to change).
`--model` / `--worker-model` accept `provider/modelId`. `inspect` does not
resume pending work. `--read-only` grants workers only `read`, confined to
the txtbx root; it is not a sandbox.

## Daemon API

- `GET /health`, `GET /snapshot` — liveness and current state.
- `POST /run`, `POST /invoke` — submit a prompt or invoke a bound surface tool.
- `POST /abort` — stop the current run and its workers. No request body is
  needed; returns `200` with `{"status":"aborted"}` or `{"status":"idle"}`.
  CLI: `txtbx abort --daemon-url http://127.0.0.1:7337`.
- `GET /events`, `GET /timeline` — live updates and history. See
  [architecture](docs/architecture.md) for worker streams and approvals.

## Packages

- `@txtbx/protocol` — contracts and ports. No Pi or OpenUI types.
- `@txtbx/core` — assignment/report validation, capability policy.
- `@txtbx/runtime-pi` — Pi Durable adapter and surface gateway.
- `@txtbx/surface-openui` — OpenUI envelope and Query/Mutation translation.
- `@txtbx/cli` — composition root.

Seam design and known limits: [docs/architecture.md](docs/architecture.md).
