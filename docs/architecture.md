# txtbx architecture

Seams are placed only where substitution is plausible; Pi Durable owns the
runtime spine (conversations, tasks, documents, recovery).

- **Worker.** `WorkerAssignment` / `WorkerReport` are the contract,
  `WorkerPort<HostContext>` the provider interface. The current provider runs
  a Pi Durable child conversation; ACP, another coding-agent process, or a
  remote device agent would be another provider.
- **Surface.** A versioned `SurfaceArtifact` with an opaque payload and
  capability bindings. `@txtbx/surface-openui` translates OpenUI requests
  into `CapabilityInvocation`s; the core never parses OpenUI Lang.
- **Capability.** Worker tools, coordinator tools, and surface calls are all
  decided by `decideCapability` in `@txtbx/core`. A surface binding names one
  capability and grants no ambient authority; mutations require approval by
  default.
- **Execution.** Pi Durable's `ExecutionEnv` is built per conversation from
  its cwd (`NodeExecutionEnv` for now).
- **Daemon.** One process owns SQLite and serves CLI or UI clients over HTTP.
  `GET /health` checks liveness and `GET /snapshot` inspects state.
  `POST /run` submits a prompt and may resume unfinished durable work.
  `POST /abort` takes no body. It uses Pi Durable's conversation abort to
  stop the coordinator and its owned workers, and withdraw queued prompts.
  It returns `200` with `{"status":"aborted"}` after cancellation settles,
  or `{"status":"idle"}` if nothing was stopped. Cancelled `/run` requests
  return `unanswered` with reason `aborted`; they are not resumed by a new
  prompt or after restart. `POST /invoke` uses the stored surface binding.
  Timeline delivery uses SSE; commands stay on HTTP.

## Timeline delivery

The ledger holds current assignments, surfaces, and approvals. An append-only
UI timeline projects root prompts and coordinator text from durable messages;
assignment, surface, and approval entries are written in the same commits as
ledger changes. Invocation entries record outcomes without query payloads.
An aborted turn emits a durable `run.aborted` item. Still-running assignments
are upserted as `failed` with `error: "aborted"`. Live coordinator and worker
partials are removed via `text.clear`.

- `GET /events` starts with a `snapshot` carrying `{ ledger, timeline, cursor,
  reset, partial }`, then sends `timeline` events newer than the snapshot cursor.
  Each event is `{ cursor, item }`; upsert by `item.itemId`, keeping the version
  with the highest `seq`.
- `GET /assignments/<id>/events` and `/assignments/<id>/timeline` use the same
  delivery and paging rules, with a separate log ID for each assignment. The
  worker snapshot contains `assignmentId` instead of `ledger`. It projects the
  child transcript: prompt, assistant text and tool calls, and text from tool
  results linked by `callId`. Thinking, non-text content and running tool output
  are not exposed. Unknown assignments return `404`.
- Cursors are `{ logId, seq }` in JSON and `logId:seq` in SSE IDs and URLs.
  `Last-Event-ID` (or `?since=` when the header is absent) resumes after a valid
  cursor, including after restart. An invalid cursor gets a snapshot with
  `reset: true`.
- The snapshot's `timeline` and `GET /timeline?before=<cursor>` return
  `{ events, hasMore, nextBefore }`. Pages are oldest-first within each page,
  exclude `before`, and prefer to start at a prompt. A turn longer than the
  window can span pages. Paging limits delivery, not storage retention.
- On either SSE stream, `text.delta` carries `{ itemId, offset, delta }`: keep
  the first `offset` UTF-16 code units and append `delta`. `text.clear` with
  `{ itemId }` removes only the partial. Neither has an SSE ID or is logged by
  txtbx. Deltas reflect Pi Durable's throttled, published progress, not
  individual tokens. They follow the durable backlog and may be coalesced.
- Clear local partials on reconnect. A fresh or reset snapshot includes the
  current `{ itemId, text }` or `null` (`GET /snapshot` also includes the
  coordinator partial). After a restart, text persisted for Pi's recovery is
  not live text; only new generation progress is shown. A valid resume skips
  the snapshot, replays durable entries, and sends any still-active text from
  offset zero. A completed message replaces its partial by `itemId` even if no
  deltas were received.

## Roles

The coordinator has exactly two tools, `delegate_worker` and
`publish_surface`, enforced by tool selection and core policy. A worker is a
child conversation with the coordinator extension removed; a fail-closed
`beforeTool` guard checks each call against the durable assignment and
current host policy, and confines `read`/`write`/`edit` paths to the txtbx
root (including through symlinks). A report that is not valid JSON in the
required shape becomes `blocked`, not success.

Publishing a surface grants no authority. Surface calls go through the
gateway: translation, policy decision, then an allowlisted executor or a
pending approval. `POST /approvals/<id>/approve` rechecks policy before using
that same executor; `POST /approvals/<id>/reject` records the decision without
executing.

The delegate tool is replay-safe (assignment ID from the tool task ID, child
found via Pi Durable ownership, deterministic submission request ID), but
external side effects from worker tools are not exactly-once.

## Known limits

- No bundled UI. The daemon API is unauthenticated and binds loopback by
  default; expose it only to trusted clients.
- Surface worker delegation has no headless executor yet.
- Workers are foreground only.
- No sandbox: `bash` runs as the host user and is not path-confined, so a
  `bash`-granted worker can reach the whole host filesystem.
- The CLI reads Pi CLI's `auth.json` through a file-backed credential store;
  a real host should use an OS keychain or secret manager.
- Pi Durable and Vite+ are pinned; upgrades need a recovery rehearsal
  against an existing database.
