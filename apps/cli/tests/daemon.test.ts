import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { Agent, get } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { createSurfaceArtifact, DEFAULT_CAPABILITY_POLICY } from "@txtbx/core";
import {
  ApprovalRecordSchema,
  CapabilityResultSchema,
  CreateInboxItemResponseSchema,
  EMPTY_LEDGER,
  ErrorResponseSchema,
  HealthResponseSchema,
  ListInboxResponseSchema,
  parseWire,
  ProjectRecordSchema,
  RunStateSchema,
  TextClearSchema,
  TextDeltaSchema,
  TimelineEventSchema,
  TimelinePageSchema,
  TimelineSnapshotSchema,
  TxtbxAbortResultSchema,
  TxtbxInspectionSchema,
  TxtbxRunResultSchema,
  WorkerTimelinePageSchema,
  WorkerTimelineSnapshotSchema,
} from "@txtbx/protocol";
import type { CapabilityPolicy, JsonObject, SurfaceArtifactInput } from "@txtbx/protocol";
import {
  createMemoryStorage,
  createScriptedDemoModels,
  CREATE_TASK_TOOL,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  openMainChatRuntime,
  openNodeSqliteStorage,
  openTxtbxRuntime,
  SurfaceArtifactsDoc,
} from "@txtbx/runtime-pi";
import type { Storage, TxtbxRuntime } from "@txtbx/runtime-pi";
import { describe, expect, it, vi } from "vite-plus/test";
import { startDaemon } from "../src/daemon.ts";

const runCli = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("txtbx daemon", () => {
  it("serves health and inspection and rejects invalid requests without starting model work", async ({
    onTestFinished,
  }) => {
    const { daemon, projectUrl, runtime } = await openDaemon(onTestFinished);
    expect(daemon.loopback).toBe(true);
    expect(new URL(daemon.url).hostname).toBe("127.0.0.1");
    const health = await fetch(`${daemon.url}/health`);
    expect(health.status).toBe(200);
    expect(parseWire(HealthResponseSchema, await health.json())).toEqual({ ok: true });

    const surface = await runtime.publishSurface({ format: "other", version: "1", payload: null });
    const before = await runtime.inspect();
    const snapshot = await fetch(`${projectUrl}/snapshot`);
    expect(snapshot.status).toBe(200);
    const inspection = parseWire(TxtbxInspectionSchema, await snapshot.json());
    expect(inspection).toEqual(before);
    expect(inspection.surfaces).toEqual({ [surface.id]: surface });

    await expectHttpError(
      post(projectUrl, "/invoke", { surfaceId: "constructor", tool: "missing" }),
      404,
      /unknown surface/,
    );
    await expectHttpError(
      post(projectUrl, "/invoke", { surfaceId: surface.id, tool: "missing" }),
      400,
      /unknown tool/,
    );
    await expectHttpError(
      post(projectUrl, "/invoke", { surfaceId: surface.id, tool: "x", args: [] }),
      400,
      /args object/,
    );
    await expectHttpError(post(projectUrl, "/run", { prompt: "  " }), 400, /nonempty prompt/);
    await expectHttpError(
      post(projectUrl, "/run", { prompt: "Read", requestId: 42 }),
      400,
      /optional string requestId/,
    );
    await expectHttpError(post(projectUrl, "/run", []), 400, /JSON object/);
    await expectHttpError(
      post(projectUrl, "/invoke", { surfaceId: surface.id, tool: " " }),
      400,
      /requires a surfaceId, tool/,
    );
    await expectHttpError(
      fetch(`${projectUrl}/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"surfaceId":${JSON.stringify(surface.id)},"tool":"x","extra":1e999}`,
      }),
      400,
      /JSON object/,
    );
    await expectHttpError(
      fetch(`${projectUrl}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
      400,
      /valid JSON/,
    );
    await expectHttpError(
      post(projectUrl, "/approvals/constructor/approve"),
      404,
      /unknown approval/,
    );
    for (const path of ["events", "timeline"]) {
      await expectHttpError(fetch(`${projectUrl}/works/constructor/${path}`), 404, /unknown work/);
    }
    expect(await runtime.inspect()).toEqual(before);
  });

  it("validates inbox item creation and exposes no external task mutation or inbox item update", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    for (const input of [
      { title: "Missing type" },
      { type: "reminder", title: "Unsupported type" },
      { type: "proposal", title: " " },
      { type: "question", title: "Invalid body", body: 42 },
    ]) {
      await expectHttpError(
        post(projectUrl, "/inbox", input),
        400,
        /requires a type.*nonempty title/,
      );
    }
    await expectHttpError(
      post(projectUrl, "/inbox", {
        type: "proposal",
        title: "External reply",
        relatedId: "inbox-06ab83c8-f000-4646-855b-4cdf4189b903",
      }),
      400,
      /relatedId is not allowed/,
    );
    await expectHttpError(fetch(`${projectUrl}/requests`), 404, /unknown endpoint/);
    await expectHttpError(
      post(projectUrl, "/requests", { type: "proposal", title: "Old route" }),
      404,
      /unknown endpoint/,
    );
    await expectHttpError(
      post(projectUrl, "/inbox", { type: "proposal", title: "Invalid key", creationKey: 42 }),
      400,
      /creationKey/,
    );
    await expectHttpError(
      post(
        projectUrl,
        "/inbox",
        { type: "proposal", title: "Not admitted" },
        { Origin: "https://other.example" },
      ),
      403,
      /untrusted write origin/,
    );
    await expectHttpError(
      post(projectUrl, "/tasks", { title: "Not a task" }),
      404,
      /unknown endpoint/,
    );
    for (const path of ["/tasks/task-1", "/inbox/inbox-1"]) {
      await expectHttpError(
        fetch(`${projectUrl}${path}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "open" }),
        }),
        404,
        /unknown endpoint/,
      );
    }
    expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
    expect(await runtime.listInbox()).toEqual([]);
  });

  it("lists tasks created by the orchestrator", async ({ onTestFinished }) => {
    const { projectUrl } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels([
        fauxAssistantMessage(fauxToolCall(CREATE_TASK_TOOL, { title: "Ship it" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Recorded"),
      ]),
    );
    const run = await post(projectUrl, "/run", { prompt: "Add a task" });
    const result = parseWire(TxtbxRunResultSchema, await run.json());
    const response = await fetch(`${projectUrl}/tasks`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(Object.values(result.ledger.tasks));
    expect(Object.values(result.ledger.tasks)).toMatchObject([
      { title: "Ship it", inboxItemIds: [] },
    ]);
  });

  it("creates and lists durable inbox items, admitting each notice once without waiting for the model", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-inbox-api-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "state.sqlite");
    const noticeStarted = latch();
    const finishNotice = latch();
    let noticeText = "";
    const { daemon, project, projectUrl, runtime, close } = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
      longResponseModels([
        async ({ messages }) => {
          const notice = messages.at(-1);
          noticeText =
            notice?.role === "user" && typeof notice.content === "string" ? notice.content : "";
          noticeStarted.resolve();
          await finishNotice.promise;
          return fauxAssistantMessage("First notice handled");
        },
        fauxAssistantMessage("Second notice handled"),
      ]),
    );
    const events = await openEvents(projectUrl, onTestFinished);
    expect(parseWire(TimelineSnapshotSchema, (await events()).data).ledger.inbox).toEqual({});

    try {
      const submission = {
        type: "proposal",
        title: "  Deliver report  ",
        body: "  Initial outline\n",
        creationKey: "deliver-report",
        status: "accepted",
        statusReason: "Not supplied by the project",
        projectId: "external",
      };
      const send = (body = submission) => post(projectUrl, "/inbox", body);
      const [creation, retry] = await Promise.all([send(), send()]);
      expect(creation.status).toBe(201);
      expect(retry.status).toBe(201);
      const wireItem: unknown = await creation.json();
      const created = parseWire(CreateInboxItemResponseSchema, wireItem);
      expect(created.id).toMatch(/^inbox-[0-9a-f-]{36}$/);
      expect(await retry.json()).toEqual(created);
      expect(created).toMatchObject({
        type: "proposal",
        title: "Deliver report",
        body: "  Initial outline\n",
        status: "open",
        updatedAt: created.createdAt,
      });
      expect(wireItem).not.toHaveProperty("statusReason");
      expect(wireItem).not.toHaveProperty("projectId");
      await noticeStarted.promise;
      expect(noticeText).toContain(created.id);
      expect(noticeText).toContain("list_inbox");
      expect(noticeText).not.toMatch(/Deliver report|Initial outline/);
      const added = { type: "inbox.item", itemId: created.id, record: created };
      expect(await nextDurableEvent(events)).toMatchObject({
        event: "timeline",
        data: eventWithItem(added),
      });

      for (const changed of [
        { ...submission, title: "Different report" },
        { ...submission, body: "New outline" },
        { ...submission, type: "notice" },
      ]) {
        await expectHttpError(send(changed), 409, /different type, title, or body/);
      }
      expect(await runtime.runState()).toEqual({ active: true, queued: 0 });

      const secondResponse = await post(projectUrl, "/inbox", {
        type: "instruction",
        title: "Follow-up instruction",
      });
      expect(secondResponse.status).toBe(201);
      const second = parseWire(CreateInboxItemResponseSchema, await secondResponse.json());
      expect(second).toMatchObject({ type: "instruction", status: "open" });
      expect(await runtime.runState()).toEqual({ active: true, queued: 1 });
      expect(await nextDurableEvent(events)).toMatchObject({
        data: eventWithItem({ type: "inbox.item", itemId: second.id }),
      });
      const list = await fetch(`${projectUrl}/inbox`);
      expect(list.status).toBe(200);
      expect(parseWire(ListInboxResponseSchema, await list.json())).toEqual([created, second]);
      const remote = await runCli(process.execPath, [
        cliPath,
        "inbox",
        "--daemon-url",
        daemon.url,
        "--project",
        project.id,
        "--json",
      ]);
      expect(JSON.parse(remote.stdout)).toEqual([created, second]);
      const expectedInbox = { [created.id]: created, [second.id]: second };
      const snapshot = await fetch(`${projectUrl}/snapshot`);
      expect(parseWire(TxtbxInspectionSchema, await snapshot.json()).ledger.inbox).toEqual(
        expectedInbox,
      );

      finishNotice.resolve();
      await expect.poll(() => runtime.runState()).toEqual({ active: false, queued: 0 });
      expect((await runtime.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
        "inbox.item",
        "inbox.item",
        "orchestrator.message",
        "orchestrator.message",
      ]);
      await close();
      const local = await runCli(process.execPath, [cliPath, "inbox", "--fake", "--db", database], {
        env: { ...process.env, TXTBX_DAEMON_URL: undefined },
      });
      expect(local.stdout).toContain(
        `- ${created.id} [proposal/open] Deliver report\n    Initial outline`,
      );
      const restarted = await openDaemon(
        onTestFinished,
        undefined,
        await openNodeSqliteStorage(database),
      );
      const restartedRetry = await post(restarted.projectUrl, "/inbox", submission);
      expect(restartedRetry.status).toBe(201);
      expect(await restartedRetry.json()).toEqual(created);
      await expectHttpError(
        post(restarted.projectUrl, "/inbox", {
          title: created.title,
          type: "proposal",
          creationKey: submission.creationKey,
        }),
        409,
        /different type, title, or body/,
      );
      expect(await restarted.runtime.runState()).toEqual({ active: false, queued: 0 });
      const restartedEvents = await openEvents(restarted.projectUrl, onTestFinished);
      const restartedSnapshot = parseWire(TimelineSnapshotSchema, (await restartedEvents()).data);
      expect(restartedSnapshot.ledger.inbox).toEqual(expectedInbox);
      expect(
        restartedSnapshot.timeline.events
          .map(({ item }) => item)
          .filter((item) => item.type === "inbox.item" && item.itemId === created.id),
      ).toEqual([added]);
    } finally {
      finishNotice.resolve();
    }
  });

  it("keeps an inbox notice queued across failure and restart until a new prompt arrives", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-pending-notice-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "state.sqlite");
    const runStarted = latch();
    const failRun = latch();
    const { projectUrl, runtime, close } = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
      longResponseModels([
        async () => {
          runStarted.resolve();
          await failRun.promise;
          return fauxAssistantMessage([], { stopReason: "error", errorMessage: "fake failure" });
        },
      ]),
    );
    const firstRun = post(projectUrl, "/run", { prompt: "Run before the notice" });
    const submission = {
      type: "proposal",
      title: "Pending proposal",
      creationKey: "pending-proposal",
    };
    let inboxItemId: string;
    try {
      await runStarted.promise;
      const creation = await post(projectUrl, "/inbox", submission);
      expect(creation.status).toBe(201);
      inboxItemId = parseWire(CreateInboxItemResponseSchema, await creation.json()).id;
      expect(await runtime.runState()).toEqual({ active: true, queued: 1 });
    } finally {
      failRun.resolve();
    }
    expect(parseWire(TxtbxRunResultSchema, await (await firstRun).json()).status).toBe(
      "unanswered",
    );
    expect(await runtime.runState()).toEqual({ active: false, queued: 1 });
    await close();

    const restarted = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
      longResponseModels([
        ({ messages }) => {
          expect(
            messages.filter(
              (message) =>
                message.role === "user" &&
                typeof message.content === "string" &&
                message.content.includes(inboxItemId),
            ),
          ).toHaveLength(1);
          return fauxAssistantMessage("Notice handled after restart");
        },
        fauxAssistantMessage("New prompt handled"),
      ]),
    );
    const retry = await post(restarted.projectUrl, "/inbox", submission);
    expect(parseWire(CreateInboxItemResponseSchema, await retry.json()).id).toBe(inboxItemId);
    expect(await restarted.runtime.runState()).toEqual({ active: false, queued: 1 });
    const nextRun = await post(restarted.projectUrl, "/run", {
      prompt: "Check the pending proposal",
    });
    expect(parseWire(TxtbxRunResultSchema, await nextRun.json())).toMatchObject({
      status: "done",
      answer: "New prompt handled",
    });
    expect(await restarted.runtime.runState()).toEqual({ active: false, queued: 0 });
  });

  it("guards every write origin and requires JSON for run and invoke", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(
      onTestFinished,
      {
        ...DEFAULT_CAPABILITY_POLICY,
        surfaceMutationCapabilities: ["txtbx.works.list"],
      },
      undefined,
      longResponseModels([fauxAssistantMessage("One"), fauxAssistantMessage("Two")]),
    );
    const surface = await runtime.publishSurface({
      format: "test",
      version: "1",
      payload: null,
      capabilities: [
        {
          name: "change",
          capability: "txtbx.works.list",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const invocation = { surfaceId: surface.id, tool: "change", effect: "mutation" };
    const write = (path: string, body?: object, headers?: Record<string, string>) =>
      post(projectUrl, path, body, headers);
    for (const [path, body] of [
      ["/run", { prompt: "Blocked" }],
      ["/invoke", invocation],
      ["/abort"],
      ["/approvals/test/approve"],
      ["/approvals/test/reject"],
    ] as const) {
      for (const origin of ["https://other.example", "http://127.0.0.1:1", "null"]) {
        await expectHttpError(write(path, body, { Origin: origin }), 403, /untrusted write origin/);
      }
    }
    for (const [path, body] of [
      ["/run", { prompt: "Blocked" }],
      ["/invoke", invocation],
    ] as const) {
      await expectHttpError(
        fetch(`${projectUrl}${path}`, { method: "POST", body: JSON.stringify(body) }),
        415,
        /application\/json/,
      );
    }
    await expectHttpError(
      write("/abort", undefined, { Origin: "http://rebind.example", Host: "rebind.example" }),
      403,
      /untrusted write origin/,
    );
    await expectHttpError(
      write("/abort", undefined, { "Sec-Fetch-Site": "cross-site" }),
      403,
      /untrusted write origin/,
    );
    expect((await runtime.timeline.page())?.events).toHaveLength(1);
    const allowed: Array<Record<string, string>> = [
      {},
      { Origin: new URL(projectUrl).origin, "Sec-Fetch-Site": "same-origin" },
    ];
    for (const headers of allowed) {
      expect((await write("/run", { prompt: "Allowed" }, headers)).status).toBe(200);
      expect((await write("/abort", undefined, headers)).status).toBe(200);
      for (const action of ["approve", "reject"]) {
        const response = await write("/invoke", invocation, headers);
        const result = parseWire(CapabilityResultSchema, await response.json());
        assert(result.status === "approval_required" && result.approvalId !== undefined);
        expect(
          (await write(`/approvals/${result.approvalId}/${action}`, undefined, headers)).status,
        ).toBe(200);
      }
    }
  });

  it("marks a resumed stream ready after replay and run state", async ({ onTestFinished }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    const initial = await openEvents(projectUrl, onTestFinished);
    const { id } = await initial();
    initial.abort();
    await runtime.publishSurface({ format: "test", version: "1", payload: null });
    const resumed = await openEvents(projectUrl, onTestFinished, id);
    const replay = await resumed(true);
    expect(replay).toMatchObject({ event: "timeline", data: eventWithItem({ type: "surface" }) });
    expect(await resumed(true)).toEqual({
      event: "run.state",
      id: "",
      data: { active: false, queued: 0 },
    });
    expect(await resumed(true)).toEqual({
      event: "ready",
      id: "",
      data: (await runtime.timeline.page())?.events.at(-1)?.cursor,
    });
  });

  it("streams active state across intermediate output and idle after a failed run", async ({
    onTestFinished,
  }) => {
    const finish = latch();
    const nextModelTurn = latch();
    onTestFinished(() => finish.resolve());
    const { projectUrl } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels([
        fauxAssistantMessage([fauxText("Intermediate text"), fauxToolCall("unknown_tool", {})], {
          stopReason: "toolUse",
        }),
        async () => {
          nextModelTurn.resolve();
          await finish.promise;
          return fauxAssistantMessage([], { stopReason: "error", errorMessage: "fake failure" });
        },
      ]),
    );
    const events = await openEvents(projectUrl, onTestFinished);
    expect((await events()).event).toBe("snapshot");
    expect(await nextRunState(events)).toEqual({ active: false, queued: 0 });
    const run = post(projectUrl, "/run", { prompt: "Fail after a tool call" });
    try {
      await nextModelTurn.promise;
      let frame = await nextDurableEvent(events);
      while (
        frame.event !== "timeline" ||
        !JSON.stringify(frame.data).includes("Intermediate text")
      ) {
        frame = await nextDurableEvent(events);
      }
      // A new/resumed stream must get activity even though the last durable item is a message.
      const resumed = await openEvents(projectUrl, onTestFinished, frame.id);
      expect(await nextRunState(resumed)).toEqual({ active: true, queued: 0 });
      finish.resolve();
      expect(parseWire(TxtbxRunResultSchema, await (await run).json()).status).toBe("unanswered");
      expect(await nextRunState(resumed)).toEqual({ active: false, queued: 0 });
    } finally {
      finish.resolve();
      await run;
    }
  });

  it("coalesces concurrent and later run retries with the same request ID", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels([fauxAssistantMessage("Only answer")]),
    );
    const send = () => post(projectUrl, "/run", { prompt: "Run once", requestId: "same-id" });
    for (const response of [...(await Promise.all([send(), send()])), await send()]) {
      expect(await response.json()).toMatchObject({ status: "done", answer: "Only answer" });
    }
    await expectHttpError(
      post(projectUrl, "/run", { prompt: "Different after settlement", requestId: "same-id" }),
      409,
      /different prompt/,
    );
    expect((await runtime.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
      "user.prompt",
      "orchestrator.message",
    ]);
  });

  it("checks the original prompt of a pre-existing Pi submission before binding its ID", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-legacy-run-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const openStorage = () => openNodeSqliteStorage(join(directory, "state.sqlite"));
    const original = await openDaemon(
      onTestFinished,
      undefined,
      await openStorage(),
      longResponseModels([fauxAssistantMessage("Legacy answer")]),
    );
    const prompt = "Original legacy prompt";
    const requestId = "legacy-id";
    // Old callers submitted directly to Pi, without a txtbx run-request record.
    const submission = await original.runtime.root.submit(
      { type: "input", content: prompt, requestId },
      BACKGROUND_CONTEXT,
    );
    expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "done" });
    const history = await original.runtime.timeline.page();
    await original.close();

    const { projectUrl, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      await openStorage(),
    );
    const send = (text: string) => post(projectUrl, "/run", { prompt: text, requestId });
    await expectHttpError(send("Different prompt"), 409, /different prompt/);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retry = await send(prompt);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ status: "done", answer: "Legacy answer" });
    }
    await expectHttpError(send("Different prompt"), 409, /different prompt/);
    expect(await runtime.timeline.page()).toEqual(history);
  });

  it("distinguishes legacy aborts with no retained prompt from verified retries", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-legacy-abort-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const openStorage = () => openNodeSqliteStorage(join(directory, "state.sqlite"));
    const original = await openDaemon(
      onTestFinished,
      undefined,
      await openStorage(),
      longResponseModels(),
    );
    const { projectUrl, runtime } = original;
    const active = { prompt: "Legacy prompt placed in transcript", requestId: "legacy-active" };
    const queued = { prompt: "Legacy prompt withdrawn from inbox", requestId: "legacy-queued" };
    const adopted = { prompt: "Legacy prompt verified in inbox", requestId: "legacy-adopted" };
    const submit = ({ prompt, requestId }: typeof active) =>
      runtime.root.submit({ type: "input", content: prompt, requestId }, BACKGROUND_CONTEXT);
    const activeSubmission = await submit(active);
    await expect.poll(() => runtime.timeline.currentPartial()).not.toBeNull();
    const queuedSubmission = await submit(queued);
    const adoptedSubmission = await submit(adopted);
    expect(await runtime.runState()).toEqual({ active: true, queued: 2 });

    // Verify an inbox-only prompt both rejects a mismatch and permits an exact retry.
    await expectHttpError(
      post(projectUrl, "/run", { ...adopted, prompt: "Different" }),
      409,
      /different prompt/,
    );
    const lookup = vi.spyOn(runtime.harness, "submission");
    const inFlightRetry = post(projectUrl, "/run", adopted);
    await expect
      .poll(() => lookup.mock.calls.some(([id]) => id === adoptedSubmission.id))
      .toBe(true);
    lookup.mockRestore();
    expect(await runtime.runState()).toEqual({ active: true, queued: 2 });

    await expectAbort(projectUrl, "aborted");
    for (const submission of [activeSubmission, queuedSubmission, adoptedSubmission]) {
      expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
        status: "unanswered",
        reason: "aborted",
      });
    }
    const response = await inFlightRetry;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "unanswered", reason: "aborted" });
    const history = await runtime.timeline.page();
    expect(history?.events.map(({ item }) => item.type)).toEqual(["user.prompt", "run.aborted"]);
    await original.close();

    const reopened = await openDaemon(onTestFinished, undefined, await openStorage());
    const send = (body: typeof active) => post(reopened.projectUrl, "/run", body);
    for (const prompt of [queued.prompt, "Different", queued.prompt]) {
      const retry = await send({ ...queued, prompt });
      expect(retry.status).toBe(409);
      expect(parseWire(ErrorResponseSchema, await retry.json())).toEqual({
        code: "legacy_prompt_unavailable",
        error: "original prompt unavailable for legacy requestId",
      });
    }
    for (const run of [active, adopted]) {
      await expectHttpError(send({ ...run, prompt: "Different" }), 409, /different prompt/);
      const retry = await send(run);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ status: "unanswered", reason: "aborted" });
    }
    expect(await reopened.runtime.timeline.page()).toEqual(history);
    expect(await reopened.runtime.runState()).toEqual({ active: false, queued: 0 });
  });

  it("aborts while idle without waking Pi or writing timeline items", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    await expectAbort(projectUrl, "idle");
    expect(await fetch(`${projectUrl}/abort`)).toMatchObject({ status: 404 });
    expect(await runtime.timeline.page()).toMatchObject({ events: [] });
    expect(runtime.harness.wake().active).toBe(false);
  });

  it("aborts orchestrator text, withdraws queued runs, and accepts a fresh run after reopening", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-abort-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const openStorage = () => openNodeSqliteStorage(join(directory, "state.sqlite"));
    const original = await openDaemon(
      onTestFinished,
      undefined,
      await openStorage(),
      longResponseModels(),
    );
    const { projectUrl, runtime } = original;
    const events = await openEvents(projectUrl, onTestFinished);
    expect((await events()).event).toBe("snapshot");
    const run = post(projectUrl, "/run", {
      prompt: "Please abort this turn",
      requestId: "aborted-turn",
    });
    const admitted = await events();
    expect(admitted.data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const partial = readDelta(await events());
    await expectHttpError(
      post(projectUrl, "/run", { prompt: "Different while running", requestId: "aborted-turn" }),
      409,
      /different prompt/,
    );
    const queued = post(projectUrl, "/run", { prompt: "Do not place this queued prompt" });
    await expect.poll(async () => (await runtime.inspect()).queuedSubmissions).toBe(2);
    const resumed = await openEvents(projectUrl, onTestFinished, admitted.id);
    expect(await nextRunState(resumed)).toEqual({ active: true, queued: 1 });

    await expectAbort(projectUrl, "aborted");
    // Withdrawal can publish queued: 0 before the active run finishes aborting.
    let state = await nextRunState(resumed);
    while (state.active) {
      state = await nextRunState(resumed);
    }
    expect(state.queued).toBe(0);
    resumed.abort();
    for (const response of await Promise.all([run, queued])) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "unanswered",
        reason: "aborted",
        answer: "",
      });
    }
    let cleared = false;
    let ended = false;
    while (!cleared || !ended) {
      const frame = await events();
      if (frame.event === "text.clear") {
        expect(parseWire(TextClearSchema, frame.data)).toEqual({ itemId: partial.itemId });
        cleared = true;
      } else if (frame.event === "timeline") {
        expect(frame.data).toMatchObject(eventWithItem({ type: "run.aborted" }));
        ended = true;
      }
    }
    await expectAbort(projectUrl, "idle");
    const history = await runtime.timeline.page();
    events.abort();
    await original.close();

    const reopened = await openDaemon(
      onTestFinished,
      undefined,
      await openStorage(),
      longResponseModels([fauxAssistantMessage("Fresh answer after restart")]),
    );
    expect(await reopened.runtime.inspect()).toMatchObject({
      liveTasks: 0,
      queuedSubmissions: 0,
      partial: null,
    });
    expect(await reopened.runtime.timeline.page()).toEqual(history);
    await expectHttpError(
      post(reopened.projectUrl, "/run", {
        prompt: "Different after restart",
        requestId: "aborted-turn",
      }),
      409,
      /different prompt/,
    );
    const duplicate = await post(reopened.projectUrl, "/run", {
      prompt: "Please abort this turn",
      requestId: "aborted-turn",
    });
    expect(await duplicate.json()).toMatchObject({ status: "unanswered", reason: "aborted" });
    const fresh = await post(reopened.projectUrl, "/run", { prompt: "New prompt after restart" });
    expect(await fresh.json()).toMatchObject({
      status: "done",
      answer: "Fresh answer after restart",
    });
  });

  it.for([true, false])(
    "aborts a streaming worker, with an active root turn: %s",
    async (activeRoot, { onTestFinished }) => {
      const directory = await mkdtemp(join(tmpdir(), "txtbx-worker-abort-"));
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const openStorage = () => openNodeSqliteStorage(join(directory, "state.sqlite"));
      const stream: FauxResponseStep = ({ messages }) => {
        const last = messages.at(-1);
        const isWorker =
          last?.role === "user" && String(last.content).startsWith("You are a txtbx worker.");
        return fauxAssistantMessage(
          isWorker || activeRoot ? "word ".repeat(4000) : "Worker started",
        );
      };
      const original = await openDaemon(
        onTestFinished,
        undefined,
        await openStorage(),
        longResponseModels([
          fauxAssistantMessage(
            fauxToolCall(DELEGATE_WORKER_TOOL, { objective: "Start a slow worker" }),
            { stopReason: "toolUse" },
          ),
          stream,
          stream,
          fauxAssistantMessage("Fresh answer in the same daemon"),
        ]),
      );
      const { projectUrl, runtime } = original;
      const root = await openEvents(projectUrl, onTestFinished);
      await root();
      const run = post(projectUrl, "/run", { prompt: "Start a worker" });
      expect((await root()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
      expect((await root()).data).toMatchObject(
        eventWithItem({ type: "work", record: { status: "running" } }),
      );
      const [id] = Object.keys((await runtime.inspect()).ledger.works);
      const worker = await openEvents(projectUrl, onTestFinished, undefined, `/works/${id}/events`);
      const snapshot = await worker();
      assert(
        typeof snapshot.data === "object" && snapshot.data !== null && "partial" in snapshot.data,
      );
      let partial = snapshot.data.partial;
      if (partial === null) {
        let frame = await worker();
        while (frame.event !== "text.delta") {
          frame = await worker();
        }
        partial = readDelta(frame);
      }
      assert(typeof partial === "object" && partial !== null && "itemId" in partial);

      if (activeRoot) {
        await expect.poll(() => runtime.timeline.currentPartial()).not.toBeNull();
      } else {
        expect(await (await run).json()).toMatchObject({
          status: "done",
          answer: "Worker started",
          ledger: { works: { [id]: { status: "running" } } },
        });
        expect((await nextDurableEvent(root)).data).toMatchObject(
          eventWithItem({ type: "orchestrator.message", text: "Worker started" }),
        );
        expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
      }
      await expectAbort(projectUrl, "aborted");
      if (activeRoot) {
        expect(await (await run).json()).toMatchObject({
          status: "unanswered",
          reason: "aborted",
          ledger: { works: { [id]: { status: "failed", error: "aborted" } } },
        });
      }
      expect((await nextDurableEvent(root)).data).toMatchObject(
        eventWithItem({
          type: "work",
          itemId: id,
          record: { status: "failed", error: "aborted" },
        }),
      );
      expect((await nextDurableEvent(root)).data).toMatchObject(
        eventWithItem({ type: "run.aborted" }),
      );
      let frame = await worker();
      while (frame.event !== "text.clear") {
        frame = await worker();
      }
      expect(parseWire(TextClearSchema, frame.data)).toEqual({ itemId: partial.itemId });
      expect(await runtime.inspect()).toMatchObject({
        liveTasks: 0,
        queuedSubmissions: 0,
        partial: null,
      });
      worker.abort();
      root.abort();

      const fresh = await post(projectUrl, "/run", { prompt: "New prompt without restart" });
      expect(await fresh.json()).toMatchObject({
        status: "done",
        answer: "Fresh answer in the same daemon",
        ledger: { works: { [id]: { status: "failed", error: "aborted" } } },
      });
      await expectAbort(projectUrl, "idle");
      const history = await runtime.timeline.page();
      await original.close();
      const reopened = await openDaemon(
        onTestFinished,
        undefined,
        await openStorage(),
        longResponseModels([fauxAssistantMessage("Fresh answer after restart")]),
      );
      expect(await reopened.runtime.timeline.page()).toEqual(history);
      expect(await reopened.runtime.inspect()).toMatchObject({
        liveTasks: 0,
        queuedSubmissions: 0,
        ledger: { works: { [id]: { status: "failed", error: "aborted" } } },
      });
      const afterRestart = await post(reopened.projectUrl, "/run", { prompt: "New after restart" });
      expect(await afterRestart.json()).toMatchObject({
        status: "done",
        answer: "Fresh answer after restart",
        ledger: { works: { [id]: { status: "failed", error: "aborted" } } },
      });
    },
  );

  it("uses the stored surface principal and reports a missing executor on approval", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    const runDemo = () =>
      post(projectUrl, "/run", {
        prompt: "Inspect this workspace",
        requestId: "demo",
      });
    const run = await runDemo();
    expect(run.status).toBe(200);
    const result = parseWire(TxtbxRunResultSchema, await run.json());
    expect(result).toMatchObject({
      status: "done",
      answer: expect.stringContaining("Worker started"),
    });
    await runtime.waitForIdle();
    const { ledger, surfaces } = await runtime.inspect();
    const duplicate = await runDemo();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ...result, ledger, surfaces });
    expect(
      (await runtime.timeline.page())?.events.filter(({ item }) => item.type === "user.prompt"),
    ).toHaveLength(1);
    const [surface] = Object.values(surfaces);
    const query = await post(projectUrl, "/invoke", {
      surfaceId: surface.id,
      tool: "list_works",
    });
    expect(query.status).toBe(200);
    expect(parseWire(CapabilityResultSchema, await query.json())).toMatchObject({
      status: "completed",
      value: [expect.objectContaining({ status: "completed" })],
    });

    const mutation = await post(projectUrl, "/invoke", {
      surfaceId: surface.id,
      tool: "delegate_worker",
      args: { objective: "Do more work" },
      principal: { kind: "system", id: "spoofed" },
      capability: "txtbx.ledger.read",
    });
    expect(mutation.status).toBe(200);
    const pending = Object.values((await runtime.inspect()).ledger.approvals)[0];
    expect(await mutation.json()).toMatchObject({
      status: "approval_required",
      approvalId: pending.id,
    });
    expect(pending.invocation).toMatchObject({
      principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
      capability: "txtbx.worker.delegate",
      surfaceBindingName: "delegate_worker",
      arguments: { objective: "Do more work" },
    });
    const approval = await post(projectUrl, `/approvals/${pending.id}/approve`);
    expect(approval.status).toBe(200);
    expect(parseWire(ApprovalRecordSchema, await approval.json())).toMatchObject({
      status: "approved",
      result: { status: "not_implemented" },
    });
    expect(Object.keys((await runtime.inspect()).ledger.works)).toHaveLength(1);
  });

  const duplicateBindings = {
    format: "test",
    version: "1",
    payload: null,
    capabilities: [
      { name: "change", capability: "txtbx.works.list", effect: "query", approval: "never" },
      {
        name: "change ",
        capability: "txtbx.works.list",
        effect: "mutation",
        approval: "required",
      },
    ],
  } satisfies SurfaceArtifactInput;

  it("rejects surface binding names that collide after trimming", async ({ onTestFinished }) => {
    const { runtime } = await openDaemon(onTestFinished);
    await expect(runtime.publishSurface(duplicateBindings)).rejects.toThrow(
      "duplicate surface capability: change",
    );
    expect((await runtime.inspect()).surfaces).toEqual({});
  });

  it("uses the exact binding from the artifact index when names are ambiguous", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished, {
      ...DEFAULT_CAPABILITY_POLICY,
      surfaceMutationCapabilities: ["txtbx.works.list"],
    });
    const surface = createSurfaceArtifact(
      { ...duplicateBindings, capabilities: [] },
      { id: "surface-ambiguous", principal: { kind: "system", id: "test" } },
    );
    // Seed the index directly: the publisher rejects ambiguous names.
    await runtime.root.commit(async (tx) => {
      const surfaces = await tx.doc(SurfaceArtifactsDoc, runtime.root.id);
      surfaces[surface.id] = {
        ...surface,
        capabilities: duplicateBindings.capabilities.map((binding) => ({
          ...binding,
          name: binding.name.trim(),
        })),
      };
    }, BACKGROUND_CONTEXT);
    const invoke = async (effect: "query" | "mutation") => {
      const response = await post(projectUrl, "/invoke", {
        surfaceId: surface.id,
        tool: "change",
        effect,
      });
      expect(response.status).toBe(200);
      return parseWire(CapabilityResultSchema, await response.json());
    };
    await expectHttpError(
      post(projectUrl, "/invoke", { surfaceId: surface.id, tool: "change" }),
      400,
      /unknown tool/,
    );
    expect(await invoke("query")).toMatchObject({ status: "completed" });
    const mutation = await invoke("mutation");
    assert(mutation.status === "approval_required" && mutation.approvalId !== undefined);
    expect(await invoke("mutation")).toEqual(mutation);
    const approved = await post(projectUrl, `/approvals/${mutation.approvalId}/approve`);
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      status: "approved",
      result: { status: "completed" },
    });
  });

  it("reads surface queries without adding timeline rows and rejects effect mismatches", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    const surface = await runtime.publishSurface({
      format: "test",
      version: "1",
      payload: null,
      capabilities: [
        { name: "list", capability: "txtbx.works.list", effect: "query", approval: "never" },
        {
          name: "change",
          capability: "txtbx.works.list",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const history = await runtime.timeline.page();
    const read = (tool: string, passive: boolean) =>
      post(projectUrl, "/invoke", { surfaceId: surface.id, tool, effect: "query", passive });
    expect(await (await read("list", true)).json()).toMatchObject({
      status: "completed",
      value: [],
    });
    await expectHttpError(read("change", true), 400, /unknown tool/);
    expect(await runtime.timeline.page()).toEqual(history);
    expect(await (await read("list", false)).json()).toMatchObject({ status: "completed" });
    expect((await runtime.timeline.page())?.events.at(-1)?.item).toMatchObject({
      type: "invocation.result",
      capability: "txtbx.works.list",
    });
  });

  it("reads surfaces separately from the ledger through bound queries", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished);
    const surface = await runtime.publishSurface({
      format: "test",
      version: "1",
      payload: null,
      capabilities: [
        { name: "ledger", capability: "txtbx.ledger.read", effect: "query", approval: "never" },
        { name: "surfaces", capability: "txtbx.surfaces.list", effect: "query", approval: "never" },
      ],
    });
    const invoke = async (tool: string) => {
      const response = await post(projectUrl, "/invoke", { surfaceId: surface.id, tool });
      expect(response.status).toBe(200);
      return parseWire(CapabilityResultSchema, await response.json());
    };

    const ledger = await invoke("ledger");
    assert(ledger.status === "completed");
    expect(ledger.value).toEqual({ version: 1, inbox: {}, tasks: {}, works: {}, approvals: {} });
    expect(await invoke("surfaces")).toMatchObject({ status: "completed", value: [surface] });
  });

  it("coalesces equivalent pending mutation requests concurrently and after restart", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-approval-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const open = async () =>
      openDaemon(
        onTestFinished,
        undefined,
        await openNodeSqliteStorage(join(directory, "state.sqlite")),
      );
    const first = await open();
    const surface = await first.runtime.publishSurface({
      format: "other",
      version: "1",
      payload: null,
      capabilities: ["change", "other"].map((name) => ({
        name,
        effect: "mutation",
        approval: "required",
        capability: "txtbx.worker.delegate",
      })),
    });
    const invoke = async (url: string, args: JsonObject, tool = "change") => {
      const response = await post(url, "/invoke", { surfaceId: surface.id, tool, args });
      expect(response.status).toBe(200);
      return parseWire(CapabilityResultSchema, await response.json());
    };
    const args = { a: { x: 1, y: 2 }, b: [3, 4] };
    const reordered = { b: [3, 4], a: { y: 2, x: 1 } };
    const [original, retry] = await Promise.all([
      invoke(first.projectUrl, args),
      invoke(first.projectUrl, reordered),
    ]);
    expect(original).toMatchObject({ status: "approval_required", approvalId: expect.any(String) });
    expect(retry).toEqual(original);
    const history = await first.runtime.timeline.page();
    expect(history?.events.map(({ item }) => item.type)).toEqual([
      "surface",
      "approval",
      "invocation.result",
    ]);
    await first.close();

    const reopened = await open();
    const { projectUrl } = reopened;
    expect(await invoke(projectUrl, reordered)).toEqual(original);
    expect(await reopened.runtime.timeline.page()).toEqual(history);
    expect(await invoke(projectUrl, { ...args, b: [4, 3] })).not.toEqual(original);
    expect(await invoke(projectUrl, args, "other")).not.toEqual(original);
    const [approvalId] = Object.keys((await reopened.runtime.inspect()).ledger.approvals);
    expect((await post(projectUrl, `/approvals/${approvalId}/reject`)).status).toBe(200);
    expect(await invoke(projectUrl, args)).not.toEqual(original);
    expect(Object.keys((await reopened.runtime.inspect()).ledger.approvals)).toHaveLength(4);
  });

  it("deduplicates identical JSON with negative zero after reopening SQLite", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-approval-json-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const open = async () =>
      openDaemon(
        onTestFinished,
        undefined,
        await openNodeSqliteStorage(join(directory, "state.sqlite")),
      );
    const first = await open();
    const surface = await first.runtime.publishSurface({
      ...duplicateBindings,
      capabilities: [
        {
          name: "change",
          capability: "txtbx.worker.delegate",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const invoke = async (url: string, args: string) => {
      // The standard post helper would stringify -0 as 0 before sending it.
      const response = await fetch(`${url}/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"surfaceId":${JSON.stringify(surface.id)},"tool":"change","args":${args}}`,
      });
      expect(response.status).toBe(200);
      return parseWire(CapabilityResultSchema, await response.json());
    };
    const original = await invoke(first.projectUrl, '{"n":-0}');
    expect(original).toMatchObject({ status: "approval_required" });
    const history = await first.runtime.timeline.page();
    await first.close();

    const { projectUrl, runtime } = await open();
    expect(await invoke(projectUrl, '{"n":-0}')).toEqual(original);
    expect(await invoke(projectUrl, '{"n":0e0}')).toEqual(original);
    expect(await runtime.timeline.page()).toEqual(history);
    const nested = await invoke(projectUrl, String.raw`{"n":[-0,null,"\u0061"]}`);
    expect(nested).not.toEqual(original);
    expect(await invoke(projectUrl, '{"n":[0,null,"a"]}')).toEqual(nested);
    expect(await invoke(projectUrl, '{"n":[0,"a",null]}')).not.toEqual(nested);
    expect(await invoke(projectUrl, '{"n":"0"}')).not.toEqual(original);
    expect(Object.keys((await runtime.inspect()).ledger.approvals)).toHaveLength(4);
  });

  it("streams timeline upserts, executes on approval, and rejects without execution", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(onTestFinished, {
      ...DEFAULT_CAPABILITY_POLICY,
      surfaceMutationCapabilities: ["txtbx.works.list"],
    });
    const surface = await runtime.publishSurface({
      format: "other",
      version: "1",
      payload: null,
      capabilities: [
        {
          name: "list",
          capability: "txtbx.works.list",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const events = await fetch(`${projectUrl}/events`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    expect(events.status).toBe(200);
    expect(events.headers.get("content-type")).toBe("text/event-stream");
    const nextEvent = eventReader(events);
    const firstFrame = await nextEvent();
    expect(firstFrame).toMatchObject({
      event: "snapshot",
      data: {
        reset: false,
        ledger: (await runtime.inspect()).ledger,
        timeline: {
          events: [eventWithItem({ type: "surface", itemId: surface.id, artifact: surface })],
        },
      },
    });
    expect(firstFrame.data).not.toHaveProperty("surfaces");
    expect(firstFrame.data).not.toHaveProperty("ledger.surfaces");

    const run = post(projectUrl, "/run", { prompt: "Inspect this workspace" });
    expect(await nextEvent()).toMatchObject({
      event: "timeline",
      data: eventWithItem({ type: "user.prompt", text: "Inspect this workspace" }),
    });
    const started = await nextEvent();
    expect(started.data).toMatchObject(
      eventWithItem({ type: "work", record: { status: "running" } }),
    );
    const updates = [
      (await nextDurableEvent(nextEvent)).data,
      (await nextDurableEvent(nextEvent)).data,
    ];
    const [workRecord] = Object.values((await runtime.inspect()).ledger.works);
    expect(started.data).toMatchObject(eventWithItem({ itemId: workRecord.work.id }));
    expectDemoWorkUpdates(updates, workRecord.work.id);
    expect((await nextDurableEvent(nextEvent)).data).toMatchObject(
      eventWithItem({ type: "surface" }),
    );
    expect((await nextDurableEvent(nextEvent)).data).toMatchObject(
      eventWithItem({
        type: "orchestrator.message",
        text: expect.stringContaining("Demo complete"),
      }),
    );
    expect((await run).status).toBe(200);

    const invoke = () => post(projectUrl, "/invoke", { surfaceId: surface.id, tool: "list" });
    const first = await invoke();
    const [pending] = Object.values((await runtime.inspect()).ledger.approvals);
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "approval", itemId: pending.id, record: pending }),
    );
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "invocation.result", result: await first.json() }),
    );
    const [approved, duplicate] = await Promise.all([
      post(projectUrl, `/approvals/${pending.id}/approve`),
      post(projectUrl, `/approvals/${pending.id}/approve`),
    ]).then((responses) => responses.sort((left, right) => left.status - right.status));
    expect(approved.status).toBe(200);
    expect(duplicate.status).toBe(409);
    const approvedRecord: unknown = await approved.json();
    expect(approvedRecord).toMatchObject({
      status: "approved",
      decidedAt: expect.any(String),
      result: {
        status: "completed",
        invocationId: pending.invocation.id,
        value: [expect.objectContaining({ status: "completed" })],
      },
    });
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "approval", itemId: pending.id, record: approvedRecord }),
    );
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({
        type: "invocation.result",
        itemId: `invocation-${pending.invocation.id}`,
        result: { status: "completed" },
      }),
    );

    const second = await invoke();
    const rejectedId = Object.values((await runtime.inspect()).ledger.approvals).find(
      (record) => record.status === "pending",
    )?.id;
    expect(rejectedId).toBeDefined();
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "approval", itemId: rejectedId, record: { status: "pending" } }),
    );
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "invocation.result", result: await second.json() }),
    );
    const rejected = await post(projectUrl, `/approvals/${rejectedId}/reject`);
    expect(rejected.status).toBe(200);
    const rejectedRecord: unknown = await rejected.json();
    expect(rejectedRecord).toMatchObject({ status: "rejected", decidedAt: expect.any(String) });
    expect(rejectedRecord).not.toHaveProperty("result");
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "approval", itemId: rejectedId, record: rejectedRecord }),
    );
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "invocation.result", result: { status: "denied" } }),
    );
    await expectHttpError(
      post(projectUrl, `/approvals/${rejectedId}/approve`),
      409,
      /already resolved/,
    );
    const snapshot = await fetch(`${projectUrl}/snapshot`);
    expect(await snapshot.json()).toMatchObject({
      ledger: { approvals: { [pending.id]: approvedRecord, [rejectedId ?? ""]: rejectedRecord } },
    });
    controller.abort();
  });

  it("streams worker transcripts and reconciles live text on reconnect", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      createScriptedDemoModels({ tokensPerSecond: 90 }),
    );
    const root = await openEvents(projectUrl, onTestFinished);
    const rootSnapshot = await root();
    const run = post(projectUrl, "/run", { prompt: "Inspect this workspace" });
    expect((await root()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const started = await root();
    expect(started.data).toMatchObject(
      eventWithItem({ type: "work", record: { status: "running" } }),
    );
    const [workId] = Object.keys((await runtime.inspect()).ledger.works);
    const path = `/works/${workId}`;
    const worker = await openEvents(projectUrl, onTestFinished, undefined, `${path}/events`);
    const workerSnapshot = await worker();
    expect(workerSnapshot.data).toMatchObject({ workId, partial: null });

    let lastWorkerEvent = workerSnapshot;
    let frame = await worker();
    while (frame.event !== "text.delta") {
      lastWorkerEvent = frame;
      frame = await worker();
    }
    const workerDelta = readDelta(frame);
    const workerAnswer = await nextDurableEvent(worker);
    expect(workerAnswer.data).toMatchObject(
      eventWithItem({
        type: "worker.message",
        itemId: workerDelta.itemId,
        text: expect.stringContaining('"status":"completed"'),
      }),
    );
    worker.abort();

    const updates = [(await nextDurableEvent(root)).data, (await nextDurableEvent(root)).data];
    expectDemoWorkUpdates(updates, workId);
    const surface = await nextDurableEvent(root);
    expect(surface.data).toMatchObject(eventWithItem({ type: "surface" }));
    const firstDelta = readDelta(await root());
    expect(firstDelta.offset).toBe(0);
    expect(firstDelta.delta.length).toBeGreaterThan(0);
    root.abort();

    const joined = await openEvents(projectUrl, onTestFinished);
    const joinedSnapshot = await joined();
    expect(parseWire(TimelineSnapshotSchema, joinedSnapshot.data)).toMatchObject({
      partial: { itemId: firstDelta.itemId, text: expect.stringMatching(/^Demo/) },
    });
    expect(await (await fetch(`${projectUrl}/snapshot`)).json()).toMatchObject({
      partial: { itemId: firstDelta.itemId },
    });
    const resumed = await openEvents(projectUrl, onTestFinished, surface.id);
    const baseline = readDelta(await resumed());
    expect(baseline).toMatchObject({ itemId: firstDelta.itemId, offset: 0 });
    const answer = await nextDurableEvent(resumed);
    expect(answer.data).toMatchObject(
      eventWithItem({
        type: "orchestrator.message",
        itemId: firstDelta.itemId,
        text: expect.stringContaining("Demo complete"),
      }),
    );
    expect(await nextDurableEvent(joined)).toEqual(answer);
    expect((await run).status).toBe(200);
    joined.abort();
    resumed.abort();

    const late = await openEvents(projectUrl, onTestFinished, undefined, `${path}/events`);
    const history = await late();
    expect(parseWire(WorkerTimelineSnapshotSchema, history.data)).toEqual(history.data);
    expect(history).toMatchObject({
      id: workerAnswer.id,
      data: {
        partial: null,
        timeline: {
          events: [
            eventWithItem({ type: "worker.prompt" }),
            eventWithItem({
              type: "worker.message",
              toolCalls: [
                expect.objectContaining({
                  callId: expect.any(String),
                  name: "read",
                  arguments: { path: "README.md" },
                }),
              ],
            }),
            eventWithItem({
              type: "worker.tool.result",
              callId: expect.any(String),
              name: "read",
              text: expect.any(String),
            }),
            workerAnswer.data,
          ],
        },
      },
    });
    late.abort();
    const replay = await openEvents(
      projectUrl,
      onTestFinished,
      lastWorkerEvent.id,
      `${path}/events`,
    );
    expect(await replay()).toEqual(workerAnswer);
    replay.abort();
    const wrongScope = await openEvents(
      projectUrl,
      onTestFinished,
      rootSnapshot.id,
      `${path}/events`,
    );
    const reset = await wrongScope();
    expect(reset.event).toBe("snapshot");
    expect(parseWire(WorkerTimelineSnapshotSchema, reset.data).reset).toBe(true);
    wrongScope.abort();
    const page = await fetch(`${projectUrl}${path}/timeline?before=${workerAnswer.id}`);
    expect(parseWire(WorkerTimelinePageSchema, await page.json())).toMatchObject({
      hasMore: false,
      events: [
        eventWithItem({ type: "worker.prompt" }),
        eventWithItem({ type: "worker.message" }),
        eventWithItem({ type: "worker.tool.result" }),
      ],
    });
    const rootPage = await fetch(`${projectUrl}/timeline`);
    expect(parseWire(TimelinePageSchema, await rootPage.json())).toMatchObject({
      events: [
        eventWithItem({ type: "user.prompt" }),
        started.data,
        ...updates,
        surface.data,
        answer.data,
      ],
    });
  }, 10_000);

  it("resumes only later events across SQLite reopen and resets invalid cursors", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-timeline-"));
    const database = join(directory, "state.sqlite");
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const original = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
    );
    let lastId: string;
    try {
      const first = await publish(original.runtime, "first");
      const initial = await openEvents(original.projectUrl, onTestFinished);
      const snapshot = await initial();
      lastId = snapshot.id;
      expect(snapshot).toMatchObject({
        event: "snapshot",
        data: { timeline: { events: [eventWithItem({ itemId: first.id })] } },
      });
      // Disconnect before the next commit; only the later event should replay.
      initial.abort();
      await publish(original.runtime, "missed");
    } finally {
      await original.close();
    }

    const { projectUrl, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
    );
    const resumed = await openEvents(projectUrl, onTestFinished, lastId);
    const replay = await resumed();
    expect(replay).toMatchObject({
      event: "timeline",
      data: eventWithItem({ artifact: { title: "missed" } }),
    });
    const [logId, lastSeq] = lastId.split(":");
    const [resumedLogId, replaySeq] = replay.id.split(":");
    expect(resumedLogId).toBe(logId);
    expect(Number(replaySeq)).toBeGreaterThan(Number(lastSeq));

    const live = await publish(runtime, "live");
    const latest = await resumed();
    expect(latest).toMatchObject({ event: "timeline", data: eventWithItem({ itemId: live.id }) });
    expect(await (await fetch(`${projectUrl}/timeline?before=${latest.id}`)).json()).toMatchObject({
      hasMore: false,
      events: [eventWithItem({ artifact: { title: "first" } }), replay.data],
    });
    resumed.abort();

    // A header overrides ?since= when both are provided, even if the query is invalid.
    const caughtUp = await openEvents(
      projectUrl,
      onTestFinished,
      latest.id,
      "/events?since=garbage",
    );
    const next = await publish(runtime, "after catch-up");
    expect(await caughtUp()).toMatchObject({
      event: "timeline",
      data: eventWithItem({ itemId: next.id }),
    });
    caughtUp.abort();

    for (const invalid of [
      "garbage",
      `00000000-0000-0000-0000-000000000000:${lastSeq}`,
      `${logId}:1`,
      `${logId}:999999`,
    ]) {
      const reset = await openEvents(projectUrl, onTestFinished, invalid);
      expect(await reset()).toMatchObject({ event: "snapshot", data: { reset: true } });
      reset.abort();
    }
    const malformedQuery = await openEvents(
      projectUrl,
      onTestFinished,
      undefined,
      `/events?since=${encodeURIComponent(`${lastId}\n`)}`,
    );
    expect(await malformedQuery()).toMatchObject({ event: "snapshot", data: { reset: true } });
    malformedQuery.abort();
    await expectHttpError(
      fetch(`${projectUrl}/timeline?before=garbage`),
      400,
      /invalid timeline cursor/,
    );
  });

  it("resumes with ?since= and drains multiple batches before sending live text", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime, close } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels(),
    );
    const initial = await openEvents(projectUrl, onTestFinished);
    const empty = await initial();
    expect(empty).toMatchObject({
      event: "snapshot",
      data: { cursor: { seq: 0 }, timeline: { events: [], hasMore: false, nextBefore: null } },
    });
    initial.abort();

    const surfaces = [];
    for (let i = 0; i < 55; i += 1) {
      surfaces.push(await publish(runtime, `surface ${i}`));
    }
    const live = await openEvents(projectUrl, onTestFinished);
    await live();
    const run = runtime.run("Answer after the replay backlog").catch((error: unknown) => error);
    onTestFinished(async () => {
      await close();
      await run;
    });
    const prompt = await live();
    expect(prompt.data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const delta = readDelta(await live());
    live.abort();

    const resumed = await openEvents(
      projectUrl,
      onTestFinished,
      undefined,
      `/events?since=${encodeURIComponent(empty.id)}`,
    );
    for (const surface of surfaces) {
      expect(await resumed()).toMatchObject({
        event: "timeline",
        data: eventWithItem({ itemId: surface.id }),
      });
    }
    expect(await resumed()).toEqual(prompt);
    const baseline = readDelta(await resumed());
    expect(baseline).toMatchObject({ itemId: delta.itemId, offset: 0 });
    expect(readDelta(await resumed())).toMatchObject({
      itemId: baseline.itemId,
      offset: baseline.delta.length,
    });
    resumed.abort();
  });

  it("rechecks the log if an empty read races a new prompt and partial", async ({
    onTestFinished,
  }) => {
    const { projectUrl, runtime, close } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels(),
    );
    const empty = latch();
    const release = latch();
    const readAfter = runtime.timeline.readAfter.bind(runtime.timeline);
    const spy = vi.spyOn(runtime.timeline, "readAfter").mockImplementationOnce(async (cursor) => {
      const events = await readAfter(cursor);
      empty.resolve();
      await release.promise;
      return events;
    });
    onTestFinished(() => {
      release.resolve();
      spy.mockRestore();
    });
    const events = await openEvents(projectUrl, onTestFinished);
    expect((await events()).event).toBe("snapshot");
    await empty.promise;

    const run = runtime
      .run("Prompt committed during an empty read")
      .catch((error: unknown) => error);
    onTestFinished(async () => {
      await close();
      await run;
    });
    await expect.poll(() => runtime.timeline.currentPartial()).not.toBeNull();
    release.resolve();
    expect(await events()).toMatchObject({
      event: "timeline",
      data: eventWithItem({ type: "user.prompt" }),
    });
    expect(readDelta(await events()).offset).toBe(0);
    events.abort();
  });

  it("drops a blocked ordinary response after the shutdown grace period", async ({
    onTestFinished,
  }) => {
    const shutdownGraceMs = 100;
    const { daemon, projectUrl, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      undefined,
      {
        shutdownGraceMs,
      },
    );
    const { started, release } = await blockInspection(runtime);
    const request = fetch(`${projectUrl}/snapshot`, { signal: AbortSignal.timeout(2000) }).catch(
      (error: unknown) => error,
    );
    try {
      await started.promise;
      const start = performance.now();
      const closed = daemon.close();
      expect(daemon.close()).toBe(closed);
      // Keep the handler blocked until shutdown and the client both settle.
      await closed;
      expect(performance.now() - start).toBeGreaterThanOrEqual(shutdownGraceMs - 5);
      expect(await request).toMatchObject({ cause: { code: "UND_ERR_SOCKET" } });
    } finally {
      release.resolve();
    }
  });

  it("delivers an ordinary response that finishes within the shutdown grace period", async ({
    onTestFinished,
  }) => {
    const { daemon, projectUrl, runtime } = await openDaemon(onTestFinished);
    const { started, release, snapshot } = await blockInspection(runtime);
    const request = fetch(`${projectUrl}/snapshot`, { signal: AbortSignal.timeout(2000) });
    await started.promise;
    const closed = daemon.close();
    release.resolve();
    const response = await request;
    expect(response.status).toBe(200);
    expect(response.headers.get("connection")).toBe("close");
    expect(await response.json()).toEqual(snapshot);
    await closed;
  });

  it("closes an idle keep-alive connection without waiting for the grace period", async ({
    onTestFinished,
  }) => {
    const { daemon } = await openDaemon(onTestFinished);
    const agent = new Agent({ keepAlive: true });
    onTestFinished(() => agent.destroy());
    await new Promise<void>((resolve, reject) => {
      agent.once("free", () => resolve());
      get(`${daemon.url}/health`, { agent }, (response) => response.resume()).once("error", reject);
    });
    await daemon.close();
  }, 2000);

  it("closes worker SSE sockets without waiting for an in-flight work lookup", async ({
    onTestFinished,
  }) => {
    const { daemon, projectUrl, runtime } = await openDaemon(onTestFinished);
    await runtime.run("Create a worker");
    const [workId] = Object.keys((await runtime.inspect()).ledger.works);
    const log = await runtime.workerTimeline(workId);
    assert(log !== undefined);
    const subscribe = vi.spyOn(log, "subscribe");
    const started = latch();
    const release = latch();
    const lookup = vi.spyOn(runtime, "workerTimeline").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return log;
    });
    const request = fetch(`${projectUrl}/works/${workId}/events`, {
      signal: AbortSignal.timeout(2000),
    }).catch((error: unknown) => error);
    try {
      await started.promise;
      // Leave lookup blocked until both close() and the socket have settled.
      await daemon.close();
      expect(await request).toMatchObject({ cause: { code: "UND_ERR_SOCKET" } });
    } finally {
      release.resolve();
      lookup.mockRestore();
    }
    await setImmediate();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("routes CLI run, abort, inspect, and invoke remotely without creating a local database", async ({
    onTestFinished,
  }) => {
    const { daemon, project, runtime } = await openDaemon(onTestFinished);
    const directory = await mkdtemp(join(tmpdir(), "txtbx-client-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "must-not-exist", "state.sqlite");
    const cli = (args: Array<string>, envUrl: string) =>
      runCli(
        process.execPath,
        [cliPath, ...args, "--project", project.id, "--db", database, "--json"],
        {
          env: { ...process.env, TXTBX_DAEMON_URL: envUrl },
        },
      );
    const run = await cli(
      ["run", "--daemon-url", daemon.url, "Inspect this workspace"],
      "http://127.0.0.1:1",
    );
    expect(JSON.parse(run.stdout)).toMatchObject({ status: "done" });
    await runtime.waitForIdle();
    const abort = await cli(["abort"], daemon.url);
    expect(JSON.parse(abort.stdout)).toEqual({ status: "idle" });
    const inspection = await cli(["inspect"], daemon.url);
    expect(JSON.parse(inspection.stdout)).toEqual(await runtime.inspect());
    const [surface] = Object.values((await runtime.inspect()).surfaces);
    const invoke = await cli(
      ["invoke", "--surface", surface.id, "--tool", "list_works"],
      daemon.url,
    );
    expect(JSON.parse(invoke.stdout)).toMatchObject({ status: "completed" });
    await expect(access(join(directory, "must-not-exist"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("inspects and invokes stored artifacts from the local CLI after reopening SQLite", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-local-cli-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const cli = (...args: Array<string>) =>
      runCli(process.execPath, [cliPath, ...args, "--fake", "--cwd", directory], {
        env: { ...process.env, TXTBX_DAEMON_URL: undefined },
      });

    const runArgs = ["run", "--request-id", "local-demo", "Inspect this workspace"];
    const run = await cli(...runArgs);
    expect(run.stdout.split("\n")[0]).toBe(
      "Demo complete: the orchestrator read the isolated worker’s report using list_works and published an OpenUI surface artifact without giving the surface ambient authority.",
    );
    expect(run.stdout).toContain("works=1 surfaces=1");
    const inspection = await cli("inspect", "--json");
    const parsed = parseWire(TxtbxInspectionSchema, JSON.parse(inspection.stdout));
    const [surface] = Object.values(parsed.surfaces);
    expect(surface?.format).toBe("openui");
    expect(run.stdout).toContain(surface.id);
    // A replay without a new follow-up still prints the original submission's answer.
    expect((await cli(...runArgs)).stdout.split("\n")[0]).toBe(
      "Worker started. I’ll read its report when it finishes.",
    );
    const result = await cli("invoke", "--surface", surface.id, "--tool", "list_works", "--json");
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed" });
  });
});

describe("main chat API", () => {
  it("shares snapshot, run deduplication, and durable SSE cursor handling", async ({
    onTestFinished,
  }) => {
    const { daemon } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels([fauxAssistantMessage("Routing answer")]),
    );
    const url = `${daemon.url}/main`;
    const snapshot = await fetch(`${url}/snapshot`);
    expect(snapshot.status).toBe(200);
    expect(parseWire(TxtbxInspectionSchema, await snapshot.json())).toMatchObject({
      ledger: EMPTY_LEDGER,
      surfaces: {},
      partial: null,
    });
    const events = await openEvents(url, onTestFinished);
    const initial = await events();
    expect(initial.event).toBe("snapshot");
    expect(parseWire(TimelineSnapshotSchema, initial.data)).toMatchObject({
      ledger: EMPTY_LEDGER,
      reset: false,
      timeline: { events: [] },
    });
    expect(await nextRunState(events)).toEqual({ active: false, queued: 0 });
    expect(await events(true)).toMatchObject({ event: "ready", id: "" });

    const input = { prompt: "Help me route this", requestId: "once" };
    for (const response of await Promise.all([
      post(url, "/run", input),
      post(url, "/run", input),
    ])) {
      expect(response.status).toBe(200);
      expect(parseWire(TxtbxRunResultSchema, await response.json())).toEqual({
        status: "done",
        answer: "Routing answer",
        ledger: EMPTY_LEDGER,
        surfaces: {},
      });
    }
    await expectHttpError(
      post(url, "/run", { ...input, prompt: "Changed" }),
      409,
      /different prompt/,
    );
    const prompt = await nextDurableEvent(events);
    const answer = await nextDurableEvent(events);
    expect(prompt).toMatchObject({
      event: "timeline",
      data: eventWithItem({ type: "user.prompt", text: input.prompt }),
    });
    expect(answer).toMatchObject({
      event: "timeline",
      data: eventWithItem({ type: "orchestrator.message", text: "Routing answer" }),
    });
    events.abort();

    const resumed = await openEvents(
      url,
      onTestFinished,
      prompt.id,
      "/events?since=bad-header-precedence",
    );
    expect(await resumed(true)).toEqual(answer);
    expect(await nextRunState(resumed)).toEqual({ active: false, queued: 0 });
    expect(await resumed(true)).toMatchObject({ event: "ready", id: "" });
    const reset = await openEvents(url, onTestFinished, undefined, "/events?since=invalid");
    const fresh = await reset();
    expect(fresh.event).toBe("snapshot");
    expect(parseWire(TimelineSnapshotSchema, fresh.data)).toMatchObject({
      reset: true,
      timeline: { events: [prompt.data, answer.data] },
    });
    reset.abort();
    await daemon.close();
    await expect(resumed(true)).rejects.toThrow();
  });

  it("streams live text and aborts active and queued prompts", async ({ onTestFinished }) => {
    const { daemon } = await openDaemon(onTestFinished, undefined, undefined, longResponseModels());
    const url = `${daemon.url}/main`;
    const events = await openEvents(url, onTestFinished);
    expect((await events()).event).toBe("snapshot");
    const run = post(url, "/run", { prompt: "Start streaming" });
    expect((await events()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const partial = readDelta(await events());
    const queued = post(url, "/run", { prompt: "Never start this" });
    let state = await nextRunState(events);
    while (state.queued === 0) {
      state = await nextRunState(events);
    }
    expect(state).toEqual({ active: true, queued: 1 });

    await expectAbort(url, "aborted");
    for (const response of await Promise.all([run, queued])) {
      expect(parseWire(TxtbxRunResultSchema, await response.json())).toMatchObject({
        status: "unanswered",
        reason: "aborted",
      });
    }
    let cleared = false;
    let aborted = false;
    while (!cleared || !aborted) {
      const frame = await events();
      if (frame.event === "text.clear") {
        expect(parseWire(TextClearSchema, frame.data)).toEqual({ itemId: partial.itemId });
        cleared = true;
      } else if (frame.event === "timeline") {
        expect(frame.data).toMatchObject(eventWithItem({ type: "run.aborted" }));
        aborted = true;
      }
    }
    await expectAbort(url, "idle");
  });

  it("guards main writes and does not expose project-only routes", async ({ onTestFinished }) => {
    const { daemon } = await openDaemon(onTestFinished);
    const url = `${daemon.url}/main`;
    const input = { prompt: "Rejected" };
    await expectHttpError(
      post(url, "/run", input, { Origin: "https://other.example" }),
      403,
      /untrusted write origin/,
    );
    await expectHttpError(
      post(url, "/abort", undefined, { "Sec-Fetch-Site": "cross-site" }),
      403,
      /untrusted write origin/,
    );
    await expectHttpError(
      post(url, "/run", input, { "Content-Type": "text/plain" }),
      415,
      /application\/json/,
    );
    await expectHttpError(post(url, "/run", { prompt: " " }), 400, /nonempty prompt/);
    for (const path of ["/invoke", "/approvals/id/approve", "/inbox"]) {
      await expectHttpError(post(url, path), 404, /unknown endpoint/);
    }
    for (const path of ["/tasks", "/inbox", "/timeline", "/works/id/events"]) {
      await expectHttpError(fetch(`${url}${path}`), 404, /unknown endpoint/);
    }
    const events = await openEvents(url, onTestFinished);
    expect(parseWire(TimelineSnapshotSchema, (await events()).data).timeline.events).toEqual([]);
  });
});

async function openDaemon(
  onFinish: (cleanup: () => Promise<void>) => void,
  policy: CapabilityPolicy = DEFAULT_CAPABILITY_POLICY,
  storage: Storage = createMemoryStorage(),
  models = createScriptedDemoModels(),
  daemonOptions: { shutdownGraceMs?: number } = {},
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "txtbx-daemon-test-"));
  let runtime: TxtbxRuntime | undefined;
  const daemon = await startDaemon({
    stateDirectory,
    port: 0,
    ...daemonOptions,
    openMainChat(databasePath, projects) {
      return openMainChatRuntime(
        {
          storage: createMemoryStorage(),
          models,
          cwd: dirname(databasePath),
          orchestratorModel: DEMO_MODEL,
        },
        projects,
      );
    },
    async openRuntime(project) {
      runtime = await openTxtbxRuntime({
        storage,
        models,
        cwd: project.root,
        orchestratorModel: DEMO_MODEL,
        policy,
        resume: "on_run",
      });
      return runtime;
    },
  });
  onFinish(async () => {
    try {
      await daemon.close();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
  const response = await post(daemon.url, "/projects", { name: "Test", root: process.cwd() });
  expect(response.status).toBe(201);
  const project = parseWire(ProjectRecordSchema, await response.json());
  const projectUrl = `${daemon.url}/projects/${project.id}`;
  const inspection = await fetch(`${projectUrl}/snapshot`);
  expect(inspection.status).toBe(200);
  await inspection.json();
  assert(runtime !== undefined);
  return { daemon, project, projectUrl, runtime, close: daemon.close };
}

async function blockInspection(runtime: TxtbxRuntime) {
  const snapshot = await runtime.inspect();
  const started = latch();
  const release = latch();
  vi.spyOn(runtime, "inspect").mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return snapshot;
  });
  return { started, release, snapshot };
}

function longResponseModels(
  responses: Array<FauxResponseStep> = [fauxAssistantMessage("word ".repeat(4000))],
) {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    tokensPerSecond: 300,
    models: [{ id: DEMO_MODEL.modelId, name: "long response" }],
  });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

function post(url: string, path: string, body?: object, headers = {}): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function expectAbort(url: string, status: "aborted" | "idle"): Promise<void> {
  const response = await post(url, "/abort");
  expect(response.status).toBe(200);
  expect(parseWire(TxtbxAbortResultSchema, await response.json())).toEqual({ status });
}

async function expectHttpError(
  request: Promise<Response>,
  status: number,
  error: RegExp,
): Promise<void> {
  const response = await request;
  expect(response.status).toBe(status);
  expect(parseWire(ErrorResponseSchema, await response.json())).toEqual({
    error: expect.stringMatching(error),
  });
}

function publish(runtime: TxtbxRuntime, title: string) {
  return runtime.publishSurface({ format: "test", version: "1", title, payload: null });
}

function eventWithItem(item: object) {
  return { item };
}

function expectDemoWorkUpdates(updates: ReadonlyArray<unknown>, workId: string) {
  const items = updates.map((value) => parseWire(TimelineEventSchema, value).item);
  expect(items.find(({ type }) => type === "work")).toMatchObject({
    itemId: workId,
    record: { status: "completed" },
  });
  expect(items.find(({ type }) => type === "orchestrator.message")).toMatchObject({
    text: expect.stringContaining("Worker started"),
  });
}

async function openEvents(
  url: string,
  onFinish: (cleanup: () => void) => void,
  lastId?: string,
  path = "/events",
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  onFinish(abort);
  const response = await fetch(`${url}${path}`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    ...(lastId === undefined ? {} : { headers: { "Last-Event-ID": lastId } }),
  });
  expect(response.status).toBe(200);
  return Object.assign(eventReader(response), { abort });
}

async function nextDurableEvent(next: ReturnType<typeof eventReader>) {
  let frame = await next();
  while (frame.id === "") {
    frame = await next();
  }
  return frame;
}

function readDelta({ event, id, data }: Awaited<ReturnType<ReturnType<typeof eventReader>>>) {
  expect(event).toBe("text.delta");
  expect(id).toBe("");
  return parseWire(TextDeltaSchema, data);
}

async function nextRunState(next: ReturnType<typeof eventReader>) {
  for (;;) {
    const frame = await next(true);
    if (frame.event === "run.state") {
      expect(frame.id).toBe("");
      return parseWire(RunStateSchema, frame.data);
    }
  }
}

function eventReader(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("expected an event stream body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  return async function next(
    includeStreamState = false,
  ): Promise<{ event: string; id: string; data: unknown }> {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error("event stream ended before the next event");
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const [eventLine, ...lines] = frame.split("\n");
    const id = lines.find((line) => line.startsWith("id: "))?.slice("id: ".length) ?? "";
    const data: unknown = JSON.parse(
      lines.find((line) => line.startsWith("data: "))?.slice("data: ".length) ?? "null",
    );
    const event = eventLine.slice("event: ".length);
    return !includeStreamState && (event === "ready" || event === "run.state")
      ? next()
      : { event, id, data };
  };
}
