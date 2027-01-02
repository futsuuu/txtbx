import { once } from "node:events";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  CreateInboxItemRequestSchema,
  InvokeRequestSchema,
  JsonObjectSchema,
  LogoutRequestSchema,
  RespondLoginRequestSchema,
  RunRequestSchema,
  safeParseWire,
  StartLoginRequestSchema,
} from "@txtbx/protocol";
import type {
  ErrorResponse,
  HealthResponse,
  JsonObject,
  PartialText,
  ProjectRecord,
  RunState,
  TextClear,
  TextDelta,
  TimelineCursor,
  TimelineEvent,
  TimelineItem,
  TimelineSnapshot,
  TxtbxLedger,
  WorkerTimelineEvent,
  WorkerTimelineItem,
  WorkerTimelineSnapshot,
} from "@txtbx/protocol";
import {
  LegacyRunPromptUnavailableError,
  InboxCreationConflictError,
  RunRequestConflictError,
  SurfaceToolLookupError,
} from "@txtbx/runtime-pi";
import type {
  ApprovalAction,
  MainChatProjects,
  MainInboxPort,
  TimelineLog,
  TxtbxConversation,
  TxtbxMainChatRuntime,
  TxtbxRuntime,
} from "@txtbx/runtime-pi";
import { AuthServiceError } from "./auth-service.ts";
import type { AuthService } from "./auth-service.ts";
import {
  openProjectRegistry,
  ProjectRegistrationError,
  projectRootIsCurrent,
} from "./project-registry.ts";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 7337;
const MAX_BODY_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 3000;

type Mutation =
  | { event: "invoke" | "create_inbox_item" }
  | { event: ApprovalAction; encodedApprovalId: string };
type EventLog =
  | TimelineLog<TimelineItem, { ledger: TxtbxLedger }>
  | TimelineLog<WorkerTimelineItem, { workId: string }>;

type EventData = {
  snapshot: TimelineSnapshot | WorkerTimelineSnapshot;
  timeline: TimelineEvent | WorkerTimelineEvent;
  "text.clear": TextClear;
  "text.delta": TextDelta;
  "run.state": RunState;
  ready: TimelineCursor;
};

export async function startDaemon({
  stateDirectory,
  openRuntime,
  openMainChat,
  openAuth,
  host = DEFAULT_DAEMON_HOST,
  port = DEFAULT_DAEMON_PORT,
  shutdownGraceMs = SHUTDOWN_GRACE_MS,
}: {
  stateDirectory: string;
  openRuntime: (
    project: ProjectRecord,
    databasePath: string,
    mainInbox: MainInboxPort,
  ) => Promise<TxtbxRuntime>;
  openMainChat: (databasePath: string, projects: MainChatProjects) => Promise<TxtbxMainChatRuntime>;
  openAuth?: () => AuthService | Promise<AuthService>;
  host?: string;
  port?: number;
  shutdownGraceMs?: number;
}): Promise<{ url: string; loopback: boolean; close: () => Promise<void> }> {
  const registry = await openProjectRegistry(stateDirectory);
  const mainDatabase = join(registry.stateDirectory, "main.sqlite");
  let mainRuntime: Promise<TxtbxMainChatRuntime> | undefined;
  let mainInboxAvailable = true;
  const mainInboxOperations = new Set<Promise<unknown>>();
  const runtimes = new Map<string, Promise<TxtbxRuntime>>();
  const streams = new Set<ServerResponse>();
  let closing: Promise<void> | undefined;
  let auth: AuthService | undefined;
  const server = createServer((request, response) => {
    // A request can still arrive on a socket that was active at shutdown.
    if (closing !== undefined) {
      response.writeHead(503, { Connection: "close" }).end();
      return;
    }
    void handleRequest(request, response);
  });
  try {
    auth = await openAuth?.();
    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("daemon did not bind a TCP address");
    }
    const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
    void recoverRuntime(mainDatabase, mainRuntimeFor, "main chat");
    for (const project of registry.list()) {
      void recoverRuntime(
        registry.databasePath(project.id),
        () => runtimeFor(project),
        `project ${project.id}`,
      );
    }
    return {
      url: `http://${urlHost}:${address.port}`,
      loopback: address.address === "::1" || /^(?:::ffff:)?127\./.test(address.address),
      close: () => (closing ??= shutdown()),
    };
  } catch (error) {
    await registry.close();
    throw error;
  }

  async function shutdown() {
    const authDrained = auth?.close();
    const drained = new Promise<void>((resolve, reject) => {
      // Bound the HTTP drain without cancelling durable work behind a response.
      const deadline = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
      server.close((error) => {
        clearTimeout(deadline);
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
    for (const stream of streams) {
      stream.destroy();
    }
    try {
      await drained;
    } finally {
      try {
        try {
          await authDrained;
        } finally {
          await closeRuntimes();
        }
      } finally {
        await registry.close();
      }
    }
  }

  async function closeRuntimes() {
    // Drain only admitted inbox operations, which do not wait for model turns.
    // Late sends wait for their project runtime to stop and are not part of this drain.
    mainInboxAvailable = false;
    await Promise.allSettled(mainInboxOperations);
    let results;
    try {
      const runtime = await mainRuntime?.catch(() => undefined);
      await runtime?.close();
    } finally {
      // Main-chat tools can still open projects until their runtime closes.
      results = await Promise.allSettled(
        [...runtimes.values()].map(async (opening) => {
          const runtime = await opening.catch(() => undefined);
          await runtime?.close();
        }),
      );
    }
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  }

  function runtimeFor(project: ProjectRecord): Promise<TxtbxRuntime> {
    const existing = runtimes.get(project.id);
    if (existing !== undefined) {
      return existing;
    }
    const opening = openProjectRuntime(project).catch((error: unknown) => {
      runtimes.delete(project.id);
      throw error;
    });
    runtimes.set(project.id, opening);
    return opening;
  }

  function mainRuntimeFor(): Promise<TxtbxMainChatRuntime> {
    return (mainRuntime ??= openMainChat(mainDatabase, {
      listProjects: registry.list,
      createProject: (input, signal) => registry.create(input, signal),
      async listProjectInbox(projectId) {
        return (await runtimeFor(requireProject(projectId))).listInbox();
      },
      async listTasks(projectId) {
        return (await runtimeFor(requireProject(projectId))).listTasks();
      },
      async sendToProject(projectId, { relatedId, ...input }, signal) {
        signal?.throwIfAborted();
        // Opening the runtime is shared with other callers; only the write is cancellable.
        const runtime = await runtimeFor(requireProject(projectId));
        signal?.throwIfAborted();
        return runtime.createInboxItem(
          input,
          relatedId === undefined
            ? { source: "main-tool", signal }
            : { source: "main-answer", relatedId, signal },
        );
      },
    }).catch((error: unknown) => {
      mainRuntime = undefined;
      throw error;
    }));
  }

  function requireProject(projectId: string): ProjectRecord {
    const project = registry.find(projectId);
    if (project === undefined) {
      throw new HttpError(404, `unknown project: ${projectId}`);
    }
    return project;
  }

  async function recoverRuntime(
    databasePath: string,
    open: () => Promise<TxtbxConversation>,
    description: string,
  ): Promise<void> {
    try {
      await access(databasePath);
    } catch {
      return;
    }
    if (closing === undefined) {
      try {
        await open();
      } catch (error) {
        console.error(`[txtbx daemon] Could not reopen ${description}:`, error);
      }
    }
  }

  async function openProjectRuntime(project: ProjectRecord): Promise<TxtbxRuntime> {
    if (!(await projectRootIsCurrent(project.root))) {
      throw new HttpError(
        409,
        `project root no longer resolves to the registered directory: ${project.root}`,
      );
    }
    return openRuntime(project, registry.databasePath(project.id), mainInboxFor(project.id));
  }

  function mainInboxFor(projectId: string): MainInboxPort {
    return {
      send: (input, signal) =>
        withMainInbox(async () => {
          signal?.throwIfAborted();
          const runtime = await mainRuntimeFor();
          signal?.throwIfAborted();
          return runtime.receiveFromProject(projectId, input, signal);
        }, signal),
      hasResultNotice: (inboxItemId) =>
        withMainInbox(async () => {
          const runtime = await mainRuntimeFor();
          return runtime.hasProjectResultNotice(projectId, inboxItemId);
        }),
    };
  }

  async function withMainInbox<T>(
    operation: () => Promise<T>,
    senderSignal?: AbortSignal,
  ): Promise<T> {
    if (!mainInboxAvailable) {
      if (senderSignal !== undefined) {
        // Pi seals the sender's harness before cancelling its tool invocation on close.
        // Wait for that cancellation rather than letting the tool commit a terminal error.
        senderSignal.throwIfAborted();
        await once(senderSignal, "abort");
        senderSignal.throwIfAborted();
      }
      throw new Error("Main inbox delivery is unavailable during daemon shutdown");
    }
    const pending = operation().finally(() => {
      mainInboxOperations.delete(pending);
    });
    mainInboxOperations.add(pending);
    return pending;
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? "";
    const path = url.split("?", 1)[0];
    const query = url.slice(path.length + 1);
    const authPath = path === "/auth" || path.startsWith("/auth/");
    const [, encodedProjectId, projectPath = ""] = /^\/projects\/([^/]+)(\/.*)?$/.exec(path) ?? [];
    let status = 200;
    let json: string;
    try {
      let body: unknown;
      if (request.method === "GET" && path === "/health") {
        body = { ok: true } satisfies HealthResponse;
      } else if (authPath && auth !== undefined) {
        response.setHeader("Cache-Control", "no-store");
        ({ body, status = 200 } = await handleAuthRequest(auth, path, request));
      } else if (request.method === "GET" && path === "/projects") {
        body = registry.list();
      } else if (request.method === "POST" && path === "/projects") {
        checkOrigin(request);
        const input = await readJsonObject(request);
        if (response.destroyed) {
          return;
        }
        body = await registry.create(input);
        status = 201;
      } else {
        if (encodedProjectId === undefined && !path.startsWith("/main/")) {
          throw new HttpError(404, "unknown endpoint");
        }
        const result =
          encodedProjectId === undefined
            ? await handleConversationRequest(
                mainRuntimeFor,
                path.slice("/main".length),
                query,
                request,
                response,
              )
            : await handleProjectRequest(
                requireProject(decodeId(encodedProjectId, "project")),
                projectPath,
                query,
                request,
                response,
              );
        if (result === undefined) {
          return;
        }
        ({ body, status = 200 } = result);
      }
      json = JSON.stringify(body);
    } catch (error) {
      let message: string;
      let code: ErrorResponse["code"];
      if (error instanceof HttpError || (authPath && error instanceof AuthServiceError)) {
        status = error.status;
        message = error.message;
      } else if (authPath) {
        // Auth errors (including unexpected parse or storage failures) can carry secrets.
        status = 500;
        message = "internal daemon error";
      } else if (error instanceof ProjectRegistrationError) {
        status = 400;
        message = error.message;
      } else if (
        error instanceof RunRequestConflictError ||
        error instanceof InboxCreationConflictError
      ) {
        status = 409;
        message = error.message;
      } else if (error instanceof LegacyRunPromptUnavailableError) {
        status = 409;
        message = error.message;
        code = "legacy_prompt_unavailable";
      } else if (error instanceof SurfaceToolLookupError) {
        status = error.target === "surface" ? 404 : 400;
        message = error.message;
      } else {
        console.error("[txtbx daemon]", error);
        status = 500;
        message = "internal daemon error";
      }
      json = JSON.stringify({
        error: message,
        ...(code === undefined ? {} : { code }),
      } satisfies ErrorResponse);
    }

    if (!response.destroyed) {
      if (response.headersSent) {
        response.destroy();
      } else {
        if (closing !== undefined) {
          response.setHeader("Connection", "close");
        }
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(json);
      }
    }
  }

  async function handleProjectRequest(
    project: ProjectRecord,
    path: string,
    query: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<{ body: object; status?: number } | undefined> {
    const mutation = matchMutation(request.method, path);
    if (mutation !== undefined) {
      checkOrigin(request);
      const runtime = await runtimeFor(project);
      if (response.destroyed) {
        return;
      }
      const body = await handleMutation(runtime, request, mutation);
      return { body, status: mutation.event === "create_inbox_item" ? 201 : 200 };
    }
    if (request.method === "GET") {
      if (path === "/tasks") {
        return { body: await (await runtimeFor(project)).listTasks() };
      }
      const [, encodedWorkId, kind] = /^\/works\/([^/]+)\/(events|timeline)$/.exec(path) ?? [];
      if (encodedWorkId !== undefined && kind === "events") {
        await openEventStream(request, response, query, async () => ({
          log: await resolveWorkerTimeline(await runtimeFor(project), encodedWorkId),
        }));
        return;
      }
      if (path === "/timeline" || (encodedWorkId !== undefined && kind === "timeline")) {
        const before = new URLSearchParams(query).get("before");
        const cursor = before === null ? undefined : decodeCursor(before);
        const runtime = await runtimeFor(project);
        const log =
          encodedWorkId === undefined
            ? runtime.timeline
            : await resolveWorkerTimeline(runtime, encodedWorkId);
        const page = cursor === null ? undefined : await log.page(cursor);
        if (page === undefined) {
          throw new HttpError(400, "invalid timeline cursor");
        }
        return { body: page };
      }
    }
    return handleConversationRequest(() => runtimeFor(project), path, query, request, response);
  }

  async function handleConversationRequest(
    open: () => Promise<TxtbxConversation>,
    path: string,
    query: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<{ body: object; status?: number } | undefined> {
    if (request.method === "GET") {
      if (path === "/snapshot") {
        return { body: await (await open()).inspect() };
      }
      if (path === "/inbox") {
        return { body: await (await open()).listInbox() };
      }
      if (path === "/events") {
        await openEventStream(request, response, query, async () => {
          const runtime = await open();
          return { log: runtime.timeline, runState: () => runtime.runState() };
        });
        return;
      }
    }
    if (request.method === "POST" && (path === "/abort" || path === "/run")) {
      checkOrigin(request);
      const runtime = await open();
      if (response.destroyed) {
        return;
      }
      if (path === "/abort") {
        request.resume();
        return { body: await runtime.abort() };
      }
      const parsed = safeParseWire(RunRequestSchema, await readJsonObject(request));
      if (!parsed.success) {
        throw new HttpError(400, "run requires a nonempty prompt and optional string requestId");
      }
      const { prompt, requestId } = parsed.data;
      return { body: await runtime.run(prompt, requestId === undefined ? {} : { requestId }) };
    }
    throw new HttpError(404, "unknown endpoint");
  }

  async function openEventStream(
    request: IncomingMessage,
    response: ServerResponse,
    query: string,
    open: () => Promise<{ log: EventLog; runState?: () => Promise<RunState> }>,
  ): Promise<void> {
    if (closing !== undefined || response.destroyed) {
      response.destroy();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let cursor: TimelineCursor | undefined;
    const since = request.headers["last-event-id"] ?? new URLSearchParams(query).get("since");
    const resume = since === null ? undefined : decodeCursor(since);
    let runState: (() => Promise<RunState>) | undefined;
    let log: EventLog;
    let sentPartial: PartialText | null = null;
    let sentRunState: RunState | undefined;
    let pending = false;
    let pumping = false;
    let ready = false;
    // Own the socket before opening the runtime or looking up the timeline.
    streams.add(response);
    response.once("close", cleanup);
    try {
      ({ log, runState } = await open());
      if (!response.destroyed) {
        await initialize();
      }
    } catch (error) {
      cleanup();
      if (!response.destroyed) {
        throw error;
      }
    }

    // No long-lived callback closes over the snapshot or subscription result.
    async function initialize() {
      const initial = await log.subscribe(resume, changed, () => response.destroy());
      unsubscribe = initial.close;
      if (response.destroyed) {
        cleanup();
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      });
      response.flushHeaders();
      if (initial.snapshot !== undefined) {
        sentPartial = initial.snapshot.partial;
        await write(eventFrame("snapshot", initial.snapshot, initial.cursor));
      }
      if (response.destroyed) {
        return;
      }
      heartbeat = setInterval(() => {
        if (!response.destroyed && !response.writableNeedDrain) {
          response.write(": keep-alive\n\n");
        }
      }, HEARTBEAT_MS);
      cursor = initial.cursor;
      changed();
    }

    function cleanup() {
      controller.abort();
      unsubscribe?.();
      unsubscribe = undefined;
      clearInterval(heartbeat);
      response.off("close", cleanup);
      streams.delete(response);
    }

    function changed() {
      pending = true;
      const after = cursor;
      if (!pumping && after !== undefined && !response.destroyed) {
        pumping = true;
        // Commit observers must not call back into the Session synchronously.
        queueMicrotask(() => void pump(after));
      }
    }

    async function pump(after: TimelineCursor) {
      try {
        // Replay and live delivery use the same bounded reads. A slow socket
        // holds at most one batch, not an ever-growing queue of notifications.
        while (!response.destroyed) {
          pending = false;
          const events = await log.readAfter(after);
          for (const event of events) {
            if (response.destroyed) {
              return;
            }
            await write(eventFrame("timeline", event, event.cursor));
            after = event.cursor;
            if (event.item.itemId === sentPartial?.itemId) {
              sentPartial = null;
            }
          }
          // A short batch is not a fence: commits can land during reads or writes.
          // Sample live text only after an empty read with no intervening notification.
          if (events.length === 0 && !pending && !response.destroyed) {
            if (runState !== undefined) {
              await sendRunState(await runState());
            }
            if (!pending) {
              await sendPartial();
              if (!pending && !ready) {
                // A client has to validate the initial replay, not just open the socket.
                ready = true;
                await write(eventFrame("ready", after));
              }
              if (!pending) {
                return;
              }
            }
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.error("[txtbx daemon] event stream", error);
          response.destroy();
        }
      } finally {
        cursor = after;
        pumping = false;
      }
    }

    async function sendRunState(next: RunState) {
      if (next.active !== sentRunState?.active || next.queued !== sentRunState.queued) {
        sentRunState = next;
        await write(eventFrame("run.state", next));
      }
    }

    async function sendPartial() {
      // Publish clear + replacement without yielding between them. A drain could
      // outlast this partial and make a separately written delta obsolete.
      const next = log.currentPartial();
      let frames = "";
      if (sentPartial !== null && sentPartial.itemId !== next?.itemId) {
        frames = eventFrame("text.clear", { itemId: sentPartial.itemId });
        sentPartial = null;
      }
      if (next !== null && next.text !== sentPartial?.text) {
        const previousText = sentPartial?.text ?? "";
        const offset = next.text.startsWith(previousText) ? previousText.length : 0;
        const delta: TextDelta = { itemId: next.itemId, offset, delta: next.text.slice(offset) };
        frames += eventFrame("text.delta", delta);
        sentPartial = next;
      }
      if (frames !== "") {
        await write(frames);
      }
    }

    async function write(frame: string) {
      if (!response.write(frame)) {
        await once(response, "drain", { signal });
      }
    }
  }
}

async function handleAuthRequest(
  auth: AuthService,
  path: string,
  request: IncomingMessage,
): Promise<{ body: object; status?: number }> {
  const [, encodedId, action] = /^\/auth\/login\/([^/]+)(?:\/(respond|cancel))?$/.exec(path) ?? [];
  if (request.method === "GET") {
    checkOrigin(request);
    if (path === "/auth") {
      return { body: await auth.status() };
    }
    if (encodedId !== undefined && action === undefined) {
      return { body: auth.get(decodeId(encodedId, "login session")) };
    }
  } else if (request.method === "POST") {
    checkOrigin(request);
    if (path === "/auth/login") {
      const parsed = safeParseWire(StartLoginRequestSchema, await readJsonObject(request));
      if (!parsed.success) {
        throw new HttpError(400, "login requires a providerId and auth type");
      }
      return { body: auth.start(parsed.data), status: 201 };
    }
    if (path === "/auth/logout") {
      const parsed = safeParseWire(LogoutRequestSchema, await readJsonObject(request));
      if (!parsed.success) {
        throw new HttpError(400, "logout requires a providerId");
      }
      return { body: await auth.logout(parsed.data.providerId) };
    }
    if (encodedId !== undefined && action !== undefined) {
      const id = decodeId(encodedId, "login session");
      if (action === "respond") {
        const parsed = safeParseWire(RespondLoginRequestSchema, await readJsonObject(request));
        if (!parsed.success) {
          throw new HttpError(400, "login response requires a promptId and string value");
        }
        return { body: auth.respond(id, parsed.data) };
      }
      request.resume();
      return { body: auth.cancel(id) };
    }
  }
  throw new HttpError(404, "unknown endpoint");
}

async function resolveWorkerTimeline(runtime: TxtbxRuntime, encodedWorkId: string) {
  const workId = decodeId(encodedWorkId, "work");
  const log = await runtime.workerTimeline(workId);
  if (log === undefined) {
    throw new HttpError(404, `unknown work: ${workId}`);
  }
  return log;
}

function matchMutation(method: string | undefined, path: string): Mutation | undefined {
  if (method !== "POST") {
    return undefined;
  }
  if (path === "/inbox") {
    return { event: "create_inbox_item" };
  }
  if (path === "/invoke") {
    return { event: "invoke" };
  }
  const [, encodedApprovalId, action] = /^\/approvals\/([^/]+)\/(approve|reject)$/.exec(path) ?? [];
  if (encodedApprovalId !== undefined && (action === "approve" || action === "reject")) {
    return { event: action, encodedApprovalId };
  }
  return undefined;
}

async function handleMutation(runtime: TxtbxRuntime, request: IncomingMessage, mutation: Mutation) {
  switch (mutation.event) {
    case "create_inbox_item": {
      const input = await readJsonObject(request);
      if (Object.hasOwn(input, "relatedId")) {
        throw new HttpError(400, "relatedId is not allowed on public inbox creation");
      }
      const parsed = safeParseWire(CreateInboxItemRequestSchema, input);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "inbox item creation requires a type (proposal, instruction, question, or notice), a nonempty title, and optional string body and creationKey",
        );
      }
      return runtime.createInboxItem(parsed.data);
    }
    case "invoke": {
      const parsed = safeParseWire(InvokeRequestSchema, await readJsonObject(request));
      if (!parsed.success) {
        throw new HttpError(400, "invoke requires a surfaceId, tool, and optional args object");
      }
      const { surfaceId, tool, args } = parsed.data;
      return runtime.invokeSurfaceTool(surfaceId, tool, args, parsed.data);
    }
    case "approve":
    case "reject": {
      const id = decodeId(mutation.encodedApprovalId, "approval");
      const resolution = await runtime.resolveApproval(id, mutation.event);
      if (resolution.status === "resolved") {
        return resolution.approval;
      }
      if (resolution.status === "not_found") {
        throw new HttpError(404, `unknown approval: ${id}`);
      }
      throw new HttpError(409, `approval already resolved: ${id}`);
    }
  }
}

function checkOrigin(request: IncomingMessage): void {
  const { origin, host, "sec-fetch-site": site } = request.headers;
  const authRead = request.method === "GET";
  // Vite preserves the browser-facing Host. Only trust same-origin HTTP on
  // loopback names, not arbitrary Host values (including DNS rebinding names).
  // Browser GETs may send fetch metadata without an Origin header.
  const checkHost = origin !== undefined || (authRead && site !== undefined);
  if (
    (site !== undefined && site !== "same-origin") ||
    (checkHost &&
      (host === undefined || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host))) ||
    (origin !== undefined && origin !== `http://${host}`)
  ) {
    request.resume();
    throw new HttpError(403, authRead ? "untrusted auth origin" : "untrusted write origin");
  }
}

async function readJsonObject(request: IncomingMessage): Promise<JsonObject> {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    request.resume();
    throw new HttpError(415, "request body requires application/json");
  }
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "request body is too large");
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new HttpError(400, "request body must be valid JSON");
  }
  // Check the whole JSON object before the endpoint schema discards extra fields.
  const parsed = safeParseWire(JsonObjectSchema, value);
  if (!parsed.success) {
    throw new HttpError(400, "request body must be a JSON object");
  }
  return parsed.data;
}

function decodeId(
  encoded: string,
  kind: "approval" | "login session" | "project" | "task" | "work",
): string {
  try {
    return decodeURIComponent(encoded);
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
    throw new HttpError(400, `invalid ${kind} ID`);
  }
}

function eventFrame<Event extends keyof EventData>(
  event: Event,
  data: EventData[Event],
  cursor?: TimelineCursor,
): string {
  const id = cursor === undefined ? "" : `id: ${cursor.logId}:${cursor.seq}\n`;
  return `event: ${event}\n${id}data: ${JSON.stringify(data)}\n\n`;
}

function decodeCursor(value: string | ReadonlyArray<string>): TimelineCursor | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):(0|[1-9]\d*)$/.exec(value);
  if (match === null) {
    return null;
  }
  const [, logId, rawSeq] = match;
  const seq = Number(rawSeq);
  return Number.isSafeInteger(seq) ? { logId, seq } : null;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
