# txtbx architecture

Seams are placed only where substitution is plausible; Pi Durable owns the
runtime spine (conversations, tasks, documents, recovery).

- **Worker.** `WorkerPort<HostContext>` takes a `WorkerWork` describing one
  delegation and returns a `WorkerReport`. The current provider runs a Pi
  Durable child conversation; another provider could use ACP, another
  coding-agent process, or a remote device agent.
- **Surface.** A versioned `SurfaceArtifact` with an opaque payload and
  capability bindings. `@txtbx/surface-openui` translates OpenUI requests
  into `CapabilityInvocation`s; the core never parses OpenUI Lang.
- **Capability.** Worker tools, orchestrator tools, and surface calls are all
  decided by `decideCapability` in `@txtbx/core`. A surface binding names one
  capability and grants no ambient authority; mutations require approval by
  default.
- **Execution.** Pi Durable's `ExecutionEnv` is built per conversation from
  its cwd (`NodeExecutionEnv` for now).
- **Daemon.** The daemon serves CLI and UI clients over HTTP and routes each
  runtime request to the conversation identified by its URL. It makes no
  orchestration or capability decisions.

## Projects and runtime requests

The daemon stores `projects.json` and `projects/<id>.sqlite` under its state
directory. Registration assigns a UUID and canonicalizes the absolute root
path, so a symlink to a registered root is not a new project. Each project's
SQLite holds its own orchestrator, worker conversations, ledger, surface
artifacts, and timeline logs. The runtime uses the project root as its cwd.
The daemon reopens existing project databases at startup to resume workers
and pending completion notices. New runtimes open on first use. On shutdown
it closes the SSE streams, bounds the HTTP drain, then closes each opened
runtime using Pi's normal durable shutdown. Local CLI commands open just
their own SQLite file.

Runtime paths below are relative to `/projects/<projectId>`.

- `POST /run` submits a prompt and returns its answer without waiting for
  background workers. An optional `requestId` deduplicates admission for the
  same exact prompt and returns `409` if reused with different text, even
  after settlement or restart. The web composer reuses it for retries.
  Legacy exception: if a queued input was withdrawn before reaching the
  transcript, Pi retains its request ID and abort outcome but not its text.
  Any retry of that ID returns `409` with code `legacy_prompt_unavailable`,
  without binding the supplied text or admitting a new run. If the original
  text is still in the inbox or transcript, normal retry rules apply.
- `POST /abort` takes no body. It stops the orchestrator and running works,
  even between orchestrator turns, and withdraws queued prompts and notices.
  It returns `200` with `{"status":"aborted"}` after cancellation settles,
  or `{"status":"idle"}` if nothing was stopped. Stopped works are marked
  `failed` with `error: "aborted"`; the timeline records `run.aborted` when
  an active turn or work is stopped. Cancelled `/run` requests return
  `unanswered` with reason `aborted`. Aborted runs and work do not resume.
- Timeline delivery uses SSE; commands stay on HTTP. Browser writes must
  come from the exact HTTP origin for the request's loopback `Host`
  (`127.0.0.1`, `localhost`, or `[::1]`), preserved through Vite. If sent,
  `Sec-Fetch-Site` must be `same-origin`. The Vite proxy disables CORS for
  reads as well. Origin-less CLI calls still work.
  Project registration, `/run`, `/invoke`, and `/inbox` writes require
  `Content-Type: application/json`.
- Inbox item creation commits the record, timeline item, creation key (if
  any), and an ID-only orchestrator notice together. The notice starts an idle
  orchestrator or queues as a follow-up, without waiting for the model. The
  inbox item row stands in for the notice in the UI. An abort can withdraw a
  notice without deleting the item. Retrying creation with the same key does
  not requeue a withdrawn notice.

## Main chat

The main chat is the cross-project entry point. It can list and register
projects, read a project's inbox with `list_project_inbox`, and deliver
inbox items to it with `send_to_project`. To answer progress questions, it can
read task and work records with `list_tasks` and `list_works`, each targeting a
registered `projectId` without changing its ledger or submitting prompts. Main
chat cannot mutate tasks, delegate, run file or shell operations, or publish
surfaces. The target project's orchestrator receives the normal ID-only notice
for deliveries and owns any execution.

Registered project orchestrators use `send_to_main` to deliver questions and
notices. Delivery records the originating project ID and publishes a timeline
upsert without starting or queuing a Pi run. Main processes them on its next
user-driven turn. It reads them with `list_inbox` and uses
`mark_inbox_item_done` after processing a notice or delivering a related
instruction to the originating project to answer a question.

The conversation uses `main.sqlite` in the daemon state directory, which is
also its cwd. The daemon opens it on first use if it is new and reopens an
existing database at startup so queued turns can resume without an HTTP
request. Shutdown closes its streams with the project streams and closes
its runtime before the projects its tools might still open. Before closing
main, the daemon stops accepting project-to-main operations and drains those
already in flight.

Main-chat tools use the same registry as `GET /projects` and `POST /projects`.
Registration checks the canonical root for duplicates and is not replayed
automatically if interrupted: the model can check the registry before
retrying. Tools that take a project ID open the target runtime just as the
project API does, which can resume that project's background activity. An
ordinary inbox item sent by an agent uses its durable tool task ID in the
recipient database (scoped by originating project for deliveries to main).
Answer instructions and final result notices instead use the item being
answered as their key. Identical retries return the current recipient item
without an extra timeline upsert or wake-up; different content conflicts.
Delivery and closing the original item are separate commits.

`GET /main/snapshot`, `GET /main/inbox`, `POST /main/run`, `POST /main/abort`,
and `GET /main/events` use the project conversation payloads, write protections,
and SSE cursor rules. The main ledger in `main.sqlite` stores its inbox;
main has no tasks, works, approvals, or surfaces. `workerModel` in
`/main/snapshot` is a compatibility field;
main chat has no worker provider. Aborting main chat prevents a pending
handoff or registration from committing, but does not undo one that has
already committed or cancel project work. There are no project-only routes
or separate timeline paging endpoint under `/main`.

`txtbx main --daemon-url <url> <prompt>` submits a prompt without selecting
a project. It also accepts `TXTBX_DAEMON_URL`, `--json`, and `--request-id`.
`txtbx main-inbox --daemon-url <url> [--json]` reads the same inbox shown above
the main-chat timeline. There is no local main-chat mode.

## Timeline delivery

The ledger holds inbox items, tasks, works, and approvals. An inbox item
starts `open`, and its type, title, and body are immutable. Only proposals can
be accepted or declined, and only proposals can carry a status reason.
In daemon mode, a project instruction or question can be marked `done` only
after a result or answer notice referencing it (`relatedId`) has been delivered
to main. In standalone mode, the orchestrator reports in the project
conversation instead. Proposal declines and completions can be reported to main
explicitly; proposal reports are not automatic. Notices can be marked `done`
after processing. `done` inbox items cannot be reopened.

Tasks are non-nested implementation units and store the links (`inboxItemIds`)
to proposals and instructions; inbox items do not store reverse links. An
accepted proposal must always have at least one linked task. Declining or
reopening an accepted proposal leaves its task links intact. An accepted
proposal is complete when all its linked tasks are `done`; completion is not
stored as an inbox status. Completing linked tasks does not close an
instruction. Work is one delegation, optionally linked to a task
via `work.taskId`. Surfaces can bind the read-only `txtbx.tasks.list` and
`txtbx.works.list` capabilities. Immutable surfaces are
stored by ID in a separate Pi Durable document, which `POST /invoke` uses to
resolve bindings.
`/snapshot` and `/run` return that index as top-level `surfaces`. SSE embeds
artifacts in timeline items instead, including on initial load and backfill.
`txtbx.ledger.read` does not return surfaces; use `txtbx.surfaces.list` to list them.

An append-only UI timeline projects root prompts and orchestrator text from
durable messages. Inbox (`inbox.item`), task, work, and approval entries
commit with ledger changes; surface entries commit with artifact publication.
Invocation entries record outcomes without query payloads.
Renderer reads can still run on historical surfaces. A `/invoke` caller can
mark a read `passive: true` to omit its invocation row; this only applies to
query bindings. An explicit query is logged even with `effect: "query"`.

- `GET /events` starts with a `snapshot` carrying `{ ledger, timeline, cursor,
  reset, partial }`, then sends `timeline` events newer than the snapshot cursor.
  Each event is `{ cursor, item }`; upsert by `item.itemId`, keeping the version
  with the highest `seq`.
- `GET /works/<id>/events` and `/works/<id>/timeline` use the same
  delivery and paging rules, with a separate log ID per work record. The
  worker snapshot contains `workId` instead of `ledger`. It projects the
  child transcript: prompt, assistant text and tool calls, and text from tool
  results linked by `callId`. Thinking, non-text content and running tool output
  are not exposed. Unknown work IDs return `404`.
- Cursors are `{ logId, seq }` in JSON and `logId:seq` in SSE IDs and URLs.
  `Last-Event-ID` (or `?since=` when the header is absent) resumes after a valid
  cursor, including after restart. An invalid cursor gets a snapshot with
  `reset: true`. The web UI closes and reconnects from its last applied
  cursor, not EventSource's received ID; an invalid snapshot forces a fresh
  snapshot. Retries back off from 1 to 30 seconds, and rejected frames leave
  the UI in an incompatibility state until replay succeeds. Both streams
  send an ID-less `ready` frame carrying the current cursor after initial
  replay and transient state; opening the socket is not enough.
- Root SSE also sends `run.state` with `{ active, queued }`: whether an
  orchestrator run is active and the number of queued inputs. This state has
  no SSE ID; it is sent on every connection and when it changes. It is
  independent of display history. Worker drill-down uses work metadata from
  the ledger and live upserts, not from the currently visible timeline window.
  Inbox and task lists use the same snapshot and live upsert pattern.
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
  orchestrator partial). After a restart, text persisted for Pi's recovery is
  not live text; only new generation progress is shown. A valid resume skips
  the snapshot, replays durable entries, and sends any still-active text from
  offset zero. A completed message replaces its partial by `itemId` even if no
  deltas were received.

## Roles

Only the project orchestrator manages project inbox obligations (`list_inbox`
and `update_inbox_item`) and manages tasks (`create_task`, `update_task`, and
`list_tasks`). It assigns work with `delegate_worker` and publishes artifacts
with `publish_surface`. Delegation returns `{workId, status: "started"}` and
records the work as `running`. Workers run independently and may run in
parallel. A report and its completion notice commit together; the notice
contains only the work ID and status. Read the report with `list_works`.
Multiple work and inbox delivery notices can queue during a run. Pi delivers
queued follow-ups one at a time at run boundaries. The backlog survives restart
and continues draining; after a failed run it waits for new input.
The standalone CLI keeps the runtime open for work and its follow-up turns.

A worker is a child conversation with the orchestrator extension removed.
A fail-closed `beforeTool` guard checks each call against the durable work
and current host policy, and confines `read`/`write`/`edit` paths to the project
root (including through symlinks). Workers can send proposals to their own
project with `send_proposal` independently of their coding grants, but cannot
list or update inbox items. A report that is not valid JSON in the required
shape becomes `blocked`, not success.

Publishing a surface grants no authority. Surface calls go through the
gateway: translation, policy decision, then an allowlisted executor or a
pending approval. `POST /approvals/<id>/approve` rechecks policy before using
that same executor; `POST /approvals/<id>/reject` records the decision without
executing. The OpenUI renderer's tool provider is query-only; a button
executes the mutation selected by its action plan on a separate path. Both
paths send their expected binding effect to the daemon. A surface awaiting
approval disables actions until the ledger reports a decision. Equivalent
invocations of the same surface binding share a pending approval; after it
resolves, another invoke can create a new approval.

## Known limits

- Existing databases using the former Request ledger, creation keys, or
  timeline format are not migrated by the Inbox rename. Use a fresh state
  directory or local SQLite path rather than reusing pre-Inbox state.
- The daemon does not serve the web UI. The daemon API is unauthenticated
  and binds loopback by default; expose it only to trusted clients. The
  browser origin check is not authentication for native clients.
- A repeatedly malformed event stalls replay rather than skipping data.
  Web run retries are kept in the current page, not persisted across reloads.
- Approval resolves one invocation, not the rest of a paused OpenUI action
  plan. Surface worker delegation has no headless executor yet.
- Replaying a delegation does not create another worker, but external side
  effects from worker tools are not exactly-once.
- No sandbox: `bash` runs as the host user and is not path-confined, so a
  `bash`-granted worker can reach the whole host filesystem.
- txtbx stores provider credentials in its own file-backed store;
  a production host should use an OS keychain or secret manager.
- Pi Durable and Vite+ are pinned; upgrades need a recovery rehearsal
  against an existing database.
