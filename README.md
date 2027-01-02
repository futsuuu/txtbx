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
vp run txtbx -- run --fake --cwd /tmp/txtbx-demo "Run the smoke demo"
vp run txtbx -- inspect --fake --cwd /tmp/txtbx-demo

# start the web UI and daemon together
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
vp run txtbx -- inbox --project "$project_id"
vp run txtbx -- main-inbox
# watch the timeline and live text (Ctrl-C to disconnect)
curl -N "$TXTBX_DAEMON_URL/projects/$project_id/events"
unset TXTBX_DAEMON_URL

# local real-model run (uses the local state directory; see Provider credentials)
vp run txtbx -- run --cwd "$PWD" --read-only "Inspect this repository"
vp run txtbx -- inspect --cwd "$PWD"
```

Vite starts and stops a daemon on port 7337 and proxies `/api` to it.
Use **Main** for chat across projects, **Projects** to register or open a
workspace, and **Settings** to manage provider credentials. On the project
screen, choose a type in **Inbox** (the default is **Proposal**), enter a title
and optional body, then click **Send to inbox**. You can still speak directly
with the orchestrator in project chat. The task list is read-only. Use
**Refresh projects** to pick up registrations made elsewhere. CLI
`project add` sends absolute roots unchanged and prefixes relative roots
with the client's current directory; the daemon resolves symlinks and `..`.

For a standalone daemon, run `vp run txtbx -- daemon`. Use a state directory
dedicated to txtbx; the daemon makes it private. It must not be inside or equal
to any registered root, or the workspace root of a local real-model run.
Only one daemon can own a state directory. If an unclean exit leaves
`daemon.lock` or `auth.json.lock`, remove the stale lock only after confirming
no txtbx process is using that state directory.

The daemon's model, thinking, read-only, and fake settings apply to all its
projects. Both model roles default to `openai/gpt-6.2-sol`. `--model` and
`--worker-model` take `provider/modelId`.
`--read-only` restricts worker coding tools to `read` within the project root;
it is not a sandbox.

Without a daemon URL, `run`, `inspect`, `tasks`, `inbox`, and `invoke` use
an implicit local project. `--cwd` defaults to the current directory and `--db`
to `<cwd>/.txtbx/state.sqlite`. With a daemon URL (`--daemon-url` or
`TXTBX_DAEMON_URL`), those commands and `abort` require `--project <id>`.
`inspect` does not resume pending work. `main-inbox [--json]` requires a daemon
and does not take `--project`.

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
- `GET /main/inbox` — list messages delivered to main chat, including the
  originating project for each item.

See [Delivery and reliability](docs/architecture.md#delivery-and-reliability)
for how prompts and notices reach the orchestrator.

See [Main chat](docs/architecture.md#main-chat) for the other `/main` endpoints.

Project runtime routes are relative to `/projects/<projectId>`. Unknown projects
return `404`; there are no unprefixed runtime routes.

| Method | Routes                                                                                                        |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| GET    | `/snapshot`, `/inbox`, `/tasks`, `/events`, `/timeline`, `/works/<workId>/events`, `/works/<workId>/timeline` |
| POST   | `/run`, `/abort`, `/inbox`, `/invoke`, `/approvals/<approvalId>/approve`, `/approvals/<approvalId>/reject`    |

`GET /inbox` lists the project's inbox items. `POST /inbox` accepts
`{ "type": "proposal", "title": "…", "body": "…", "creationKey": "…" }`.
The type (`proposal`, `instruction`, `question`, or `notice`) and a nonblank
`title` are required; `body` and `creationKey` are optional.
Creation returns the inbox item with `201`, or `409` if the creation key is
already in use for different content. This endpoint does not accept `relatedId`.

See [Inboxes](docs/architecture.md#inboxes) for lifecycle and delivery guarantees.

### Provider credentials

Provider login is via the daemon API. All projects share its credentials.
`auth.json` lives in the txtbx state directory: by default `$XDG_STATE_HOME/txtbx`
(or `~/.local/state/txtbx`) for standalone daemons and local runs; Vite dev uses
`txtbx-dev` in the same base directory. Override with `TXTBX_STATE_DIR` or, when
invoking `txtbx` directly, `--state-dir`. For local commands `--state-dir` only
changes the credential location. To sign in for local use, run a daemon with
that same state directory. Real daemons also keep a stable OAuth device UUID
in `installation-id` there. Providers can use ambient auth, such as environment
variables. `--fake` uses in-memory credentials and never touches `auth.json`.

| Method and route                | Request and result                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth`                     | `{ providers: [...] }`: entries contain `providerId`, `name`, `methods` (each `{ type, name, login }`), `configured`, and optional `stored: { type }`, `source`, and `loginSessionId`.        |
| `POST /auth/login`              | `{ providerId, type }` (`api_key` or `oauth`) starts a session (`201`). Unknown providers return `404`, unsupported methods `400`, and another pending login for that provider `409`.         |
| `GET /auth/login/<id>`          | Poll the session view.                                                                                                                                                                        |
| `POST /auth/login/<id>/respond` | Send `{ promptId, value }` and receive the updated view. A finished session or missing/mismatched prompt returns `409`; a missing/non-string value or invalid select option ID returns `400`. |
| `POST /auth/login/<id>/cancel`  | Cancel a pending session or return a finished session unchanged.                                                                                                                              |
| `POST /auth/logout`             | `{ providerId }` removes the saved credential and returns `{ providerId, stored: false }`. Pending login returns `409`; an unknown provider with no saved credential returns `404`.           |

For each method, `login` says whether it supports interactive setup. A provider
can be `configured` without a `stored` credential, for example via an environment
variable named in `source`. `loginSessionId` is present only while a login is pending.

After starting a login, poll for prompts and provider display events (`info`,
`auth_url`, `device_code`, `progress`; only the last 20 are kept). A session
includes `id`, `providerId`, `type`, `status`, `createdAt`, `expiresAt`, `events`,
and an optional `prompt` or generic `error`. Prompts have an `id`, `type`, and
`message`, and may include a `placeholder` or select `options` and `default`.
All routes that take a session ID return `404` for an unknown or purged session.
Use the prompt ID when responding; poll again for the next prompt or a terminal
status. `secret` and `manual_code` replies are trimmed and return `400` if
empty or if they contain ASCII control characters. Submitted values and
stored credentials are not returned. Browser redirects are not caught by the
daemon itself: flows can use their own loopback
listener or offer a `manual_code` prompt to paste a code or redirect URL.

A `pending` session can run for up to ten minutes. A `completed`, `failed`,
`cancelled`, or `expired` session is retained for five minutes after finishing;
`expiresAt` (ISO 8601) is the pending deadline or the finished session's purge
time. Terminal sessions no longer expose `auth_url` or `device_code` events.
Cancellation or expiry does not roll back a credential write already in
progress. Auth GETs and POSTs check that browser requests are same-origin on
loopback; native clients may omit browser headers.

## Packages

- `@txtbx/protocol` — contracts and ports. No Pi or OpenUI types.
- `@txtbx/core` — validation for delegated work and worker reports, capability policy.
- `@txtbx/runtime-pi` — Pi Durable adapter and surface gateway.
- `@txtbx/surface-openui` — OpenUI envelope and Query/Mutation translation.
- `@txtbx/cli` — composition root.
- `@txtbx/web` — Solid timeline and OpenUI surface renderer.

Seam design and known limits: [docs/architecture.md](docs/architecture.md).
