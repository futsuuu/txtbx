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
  even between orchestrator turns. For queued inputs, see
  [Delivery and reliability](#delivery-and-reliability). It returns `200` with
  `{"status":"aborted"}` after cancellation settles, or `{"status":"idle"}` if
  nothing was stopped. Stopped works are marked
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

## Main chat

Main chat is the cross-project entry point. It can list and register projects
and route work or questions through [inbox delivery](#inboxes), not direct
project prompts. Overviews and progress are based on `list_projects`, the main
and project inbox lists, and `list_tasks`. The project reads target a registered
`projectId`. Main chat has no access to Work records or worker reports and
cannot mutate tasks, delegate, run file or shell operations, or publish surfaces.

The conversation uses `main.sqlite` in the daemon state directory, which is
also its cwd. The daemon opens it on first use if it is new and reopens an
existing database at startup so queued turns can resume without an HTTP
request. Shutdown closes its streams with the project streams and closes
its runtime before the projects its tools might still open. Before closing
main, the daemon drains already admitted project-to-main inbox operations.
Later sends wait for the sending tool's shutdown signal outside that drain.
Project shutdown interrupts those tools before they can record a terminal error,
so Pi can replay their pending sends after restart.

Main-chat tools use the same registry as `GET /projects` and `POST /projects`.
Registration checks the canonical root for duplicates and is not replayed
automatically if interrupted: the model can check the registry before
retrying. Tools that take a project ID open the target runtime just as the
project API does, which can resume that project's background activity.

`GET /main/snapshot`, `POST /main/run`, `POST /main/abort`, and
`GET /main/events` use the project conversation payloads, write protections,
and SSE cursor rules. See the [README API reference](../README.md#daemon-api)
for inbox routes. Main has no tasks, works, approvals, surfaces, or worker
provider; `workerModel` in `/main/snapshot` is a compatibility field. Aborting
main can prevent a pending registration or handoff, but cannot undo a commit
or cancel project work. There are no project-only routes or separate timeline
paging endpoint under `/main`.

`txtbx main --daemon-url <url> <prompt>` submits a prompt without selecting
a project. It also accepts `TXTBX_DAEMON_URL`, `--json`, and `--request-id`.
There is no local main-chat mode.

## Inboxes

### Records and ownership

Each recipient stores its own `InboxItem` records in its root ledger, in the
project database or `main.sqlite`. Items have a recipient-generated
`inbox-<uuid>` ID, a `type`, a trimmed nonblank `title`, and an optional `body`
preserved as supplied. A `relatedId` can point to an item in the opposite
inbox. Only main items carry a daemon-set `projectId`: it identifies the
originating project for routing replies, not a sender identity. These fields
are immutable. Items start `open` with equal `createdAt` and `updatedAt`
timestamps. `updatedAt` changes only when `status` or `statusReason` changes;
an identical status update adds no timeline event.

The project orchestrator can list and update its own inbox and, in daemon mode,
send `question` and `notice` items with `send_to_main`. Workers can only send
proposals to their own project with `send_proposal`, independently of their
coding grants. Main uses `list_inbox` and `mark_inbox_item_done` on its own inbox,
`list_project_inbox` to read a project's inbox, and `send_to_project` to deliver
any of the four item types. Delivery does not give the sender status control
in the recipient's inbox.

### Status and task links

| Type          | Status and completion                                                                                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proposal`    | Can move between `open`, `accepted`, and `declined`. Only proposals can carry a `statusReason`; the orchestrator records a reason when declining.                                                               |
| `instruction` | Required action. The project can mark it `done` once the result is delivered to main as a related notice.                                                                                                       |
| `question`    | Mark `done` after delivering the answer. If the question is in a project inbox, send a related answer notice to main. If it is in the main inbox, send a related answer instruction to the originating project. |
| `notice`      | Mark `done` after reading and processing it. Do not send a reply.                                                                                                                                               |

`done` is terminal. A blocked instruction or unanswered question stays open.
Without a main inbox, a standalone orchestrator reports results and answers
in its own conversation before marking items done.

Tasks store `inboxItemIds` links to proposals and instructions in the same
project; the inbox stores no reverse links. Supplying `inboxItemIds` to
`update_task` replaces all links; omitting it preserves them. A proposal needs
at least one linked task to be accepted and must keep at least one while
accepted. Reopening or declining it leaves existing links intact. Completion
is derived: the proposal must be accepted and all linked tasks must be `done`.
Adding an unfinished task makes it incomplete again. Completing tasks does
not close an instruction.

The orchestrator sends proposal decline and completion notices explicitly;
there is no automatic report. It should check for completion when accepting a
proposal, changing task links, or finishing tasks, and report only verified
outcomes. See [Inbox limitations](#inbox-limitations).

### Replies

`relatedId` points from the new item to the item in the sender's own inbox
being clarified, answered, or reported on. A main question or notice can point
to a project proposal, instruction, or question. The only link in the other
direction is a project instruction answering a main question for that same
project. The sender validates the reference when delivering; public project
creation and the worker tool cannot create these links.

For example, a project receives proposal `P1`, “Replace the export format.”
Its orchestrator sends main question `M1`, “Must old exports remain valid?”,
with `relatedId = P1`. After the user answers, main sends the originating
project instruction `P2`, “Preserve support for old exports,” with enough
context to act and `relatedId = M1`. Main can now mark `M1` done. The project
applies the decision, reports the result in a main notice with `relatedId = P2`,
and then marks `P2` done. `P1` keeps its own proposal lifecycle.

### Delivery and reliability

Creation commits the recipient's record, timeline upsert, and optional creation
key together. In a project the same transaction admits an ID-only Pi input
without waiting for the model. The inbox row stands in for the project delivery
notice in the UI. The txtbx inbox ledger is separate from Pi Durable's submission
queue. Main inbox delivery is passive: it submits no Pi input, and main processes
incoming questions and notices on a user-driven turn.

An input wakes an idle conversation. During an active run:

| Input                                 | Pi Durable delivery mode |
| ------------------------------------- | ------------------------ |
| User prompt to a project or main chat | `steer`                  |
| Project inbox instruction or question | `steer`                  |
| Project inbox proposal or notice      | `followUp`               |
| Blocked or failed worker report       | `steer`                  |
| Completed worker report               | `followUp`               |

A steer lands at the next boundary without interrupting an in-flight model call;
two prompts that join the same run can return the same assistant answer. Pi
delivers follow-ups one at a time at run boundaries. The queue survives restart.
An abort withdraws queued user prompts but keeps queued project inbox and worker
notices. Kept inputs wait for new input after an abort, as they do after a failed
run.

An identical retry with the same creation key returns the current item with
no extra upsert or wake-up; different content conflicts. Public project
creation can supply a key. Agent sends normally use their durable tool task
IDs (scoped by originating project for deliveries to main). Answer instructions
and final notices for project instructions or questions instead key off the
item being answered or reported on.

When closing an item requires an answer or result in the opposite inbox, the
recipient record must commit first. The source owner checks delivery evidence
before updating its own status, without holding a transaction across databases.
For final project notices, it checks the result creation key in main rather than
matching a related notice. Send a related question or an unlinked notice for
interim updates. If the send fails, leave the source obligation open. If the status
update is interrupted after delivery, the recipient item remains committed;
a retry can reuse it rather than sending again.

### Inbox limitations

- Cross-database delivery and source status changes are separate commits.
- Explicit proposal reports can be omitted or interrupted. The project ledger
  remains authoritative.
- Idempotency prevents duplicate delivery for a creation key, not equivalent
  messages that a model independently composes.
- Inbox lists return all retained items, without retention or pagination.
- Standalone projects have no main inbox.

## Timeline delivery

See [Inboxes](#inboxes) for inbox state and delivery. Tasks record outcomes;
Work is one delegation, optionally linked to a task via `work.taskId`.
Surfaces can bind the read-only `txtbx.tasks.list` and `txtbx.works.list`
capabilities. Immutable surfaces are stored by ID in a separate Pi Durable
document, which `POST /invoke` uses to resolve bindings.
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

The project orchestrator handles [project inbox obligations](#inboxes) and
manages tasks (`create_task`, `update_task`, and `list_tasks`). It assigns work
with `delegate_worker` and publishes artifacts with `publish_surface`.
Delegation returns `{workId, status: "started"}` and
records the work as `running`. Workers run independently and may run in
parallel. A report and its completion notice commit together; the notice
contains only the work ID and status. Read the report with `list_works`.
The standalone CLI keeps the runtime open for work and the resulting turns.

A worker is a child conversation with the orchestrator extension removed.
A fail-closed `beforeTool` guard checks each call against the durable work
and current host policy, and confines `read`/`write`/`edit` paths to the project
root (including through symlinks). [Inbox permissions](#records-and-ownership)
are separate from coding grants. A report that is not valid JSON in the
required shape becomes `blocked`, not success.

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

- See [Inbox limitations](#inbox-limitations) for delivery and retention limits.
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
