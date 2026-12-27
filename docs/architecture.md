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
  `GET /health` checks liveness, `GET /snapshot` inspects state, and only
  `POST /run` resumes work. `POST /invoke` uses the stored surface binding.
  `GET /events` sends a snapshot first, then request-completion events.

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
  default; expose it only to trusted clients. Events are live-only, with no replay.
- Surface worker delegation has no headless executor yet.
- Workers are foreground only.
- No sandbox: `bash` runs as the host user and is not path-confined, so a
  `bash`-granted worker can reach the whole host filesystem.
- The CLI reads Pi CLI's `auth.json` through a file-backed credential store;
  a real host should use an OS keychain or secret manager.
- Pi Durable and Vite+ are pinned; upgrades need a recovery rehearsal
  against an existing database.
