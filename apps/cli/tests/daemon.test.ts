import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { Agent, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DEFAULT_CAPABILITY_POLICY } from "@txtbx/core";
import {
  ApprovalRecordSchema,
  CapabilityResultSchema,
  ErrorResponseSchema,
  HealthResponseSchema,
  parseWire,
  TextClearSchema,
  TextDeltaSchema,
  TimelinePageSchema,
  TimelineSnapshotSchema,
  TxtbxAbortResultSchema,
  TxtbxInspectionSchema,
  TxtbxRunResultSchema,
  WorkerTimelinePageSchema,
  WorkerTimelineSnapshotSchema,
} from "@txtbx/protocol";
import type { CapabilityPolicy } from "@txtbx/protocol";
import {
  createMemoryStorage,
  createScriptedDemoModels,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  openNodeSqliteStorage,
  openTxtbxRuntime,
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
    const { daemon, runtime } = await openDaemon(onTestFinished);
    expect(daemon.loopback).toBe(true);
    expect(new URL(daemon.url).hostname).toBe("127.0.0.1");
    const health = await fetch(`${daemon.url}/health`);
    expect(health.status).toBe(200);
    expect(parseWire(HealthResponseSchema, await health.json())).toEqual({ ok: true });

    const surface = await runtime.publishSurface({ format: "other", version: "1", payload: null });
    const before = await runtime.inspect();
    const snapshot = await fetch(`${daemon.url}/snapshot`);
    expect(snapshot.status).toBe(200);
    expect(parseWire(TxtbxInspectionSchema, await snapshot.json())).toEqual(before);

    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: "constructor", tool: "missing" }),
      404,
      /unknown surface/,
    );
    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "missing" }),
      400,
      /unknown tool/,
    );
    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "x", args: [] }),
      400,
      /args object/,
    );
    await expectHttpError(post(daemon.url, "/run", { prompt: "  " }), 400, /nonempty prompt/);
    await expectHttpError(
      post(daemon.url, "/run", { prompt: "Read", requestId: 42 }),
      400,
      /optional string requestId/,
    );
    await expectHttpError(post(daemon.url, "/run", []), 400, /JSON object/);
    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: surface.id, tool: " " }),
      400,
      /requires a surfaceId, tool/,
    );
    await expectHttpError(
      fetch(`${daemon.url}/invoke`, {
        method: "POST",
        body: `{"surfaceId":${JSON.stringify(surface.id)},"tool":"x","extra":1e999}`,
      }),
      400,
      /JSON object/,
    );
    await expectHttpError(
      fetch(`${daemon.url}/run`, { method: "POST", body: "{" }),
      400,
      /valid JSON/,
    );
    await expectHttpError(
      post(daemon.url, "/approvals/constructor/approve"),
      404,
      /unknown approval/,
    );
    for (const path of ["events", "timeline"]) {
      await expectHttpError(
        fetch(`${daemon.url}/assignments/constructor/${path}`),
        404,
        /unknown assignment/,
      );
    }
    expect(await runtime.inspect()).toEqual(before);
  });

  it("aborts while idle without waking Pi or writing timeline items", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    await expectAbort(daemon.url, "idle");
    expect(await fetch(`${daemon.url}/abort`)).toMatchObject({ status: 404 });
    expect(await runtime.timeline.page()).toMatchObject({ events: [] });
    expect(runtime.harness.wake().active).toBe(false);
  });

  it("aborts coordinator text, withdraws queued runs, and accepts a fresh run after reopening", async ({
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
    const { daemon, runtime } = original;
    const events = await openEvents(daemon.url, onTestFinished);
    expect((await events()).event).toBe("snapshot");
    const run = post(daemon.url, "/run", {
      prompt: "Please abort this turn",
      requestId: "aborted-turn",
    });
    expect((await events()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const partial = readDelta(await events());
    const queued = post(daemon.url, "/run", { prompt: "Do not place this queued prompt" });
    await expect.poll(async () => (await runtime.inspect()).queuedSubmissions).toBe(2);

    await expectAbort(daemon.url, "aborted");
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
    await expectAbort(daemon.url, "idle");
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
    const duplicate = await post(reopened.daemon.url, "/run", {
      prompt: "Please abort this turn",
      requestId: "aborted-turn",
    });
    expect(await duplicate.json()).toMatchObject({ status: "unanswered", reason: "aborted" });
    const fresh = await post(reopened.daemon.url, "/run", { prompt: "New prompt after restart" });
    expect(await fresh.json()).toMatchObject({
      status: "done",
      answer: "Fresh answer after restart",
    });
  });

  it("cascades abort to a streaming worker, records its failure, and runs again without restarting", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels([
        fauxAssistantMessage(
          fauxToolCall(DELEGATE_WORKER_TOOL, { objective: "Start a slow worker" }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("word ".repeat(4000)),
        fauxAssistantMessage("Fresh answer in the same daemon"),
      ]),
    );
    const root = await openEvents(daemon.url, onTestFinished);
    await root();
    const run = post(daemon.url, "/run", { prompt: "Delegate and wait" });
    expect((await root()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    expect((await root()).data).toMatchObject(
      eventWithItem({ type: "assignment", record: { status: "running" } }),
    );
    const [id] = Object.keys((await runtime.inspect()).ledger.assignments);
    const worker = await openEvents(
      daemon.url,
      onTestFinished,
      undefined,
      `/assignments/${id}/events`,
    );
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

    await expectAbort(daemon.url, "aborted");
    expect(await (await run).json()).toMatchObject({
      status: "unanswered",
      reason: "aborted",
      ledger: { assignments: { [id]: { status: "failed", error: "aborted" } } },
    });
    expect((await nextDurableEvent(root)).data).toMatchObject(
      eventWithItem({
        type: "assignment",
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

    const fresh = await post(daemon.url, "/run", { prompt: "New prompt without restart" });
    expect(await fresh.json()).toMatchObject({
      status: "done",
      answer: "Fresh answer in the same daemon",
    });
  });

  it("uses the stored surface principal and reports a missing executor on approval", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    const runDemo = () =>
      post(daemon.url, "/run", {
        prompt: "Inspect this workspace",
        requestId: "demo",
      });
    const run = await runDemo();
    expect(run.status).toBe(200);
    const result = parseWire(TxtbxRunResultSchema, await run.json());
    expect(result).toMatchObject({
      status: "done",
      answer: expect.stringContaining("Demo complete"),
    });
    const duplicate = await runDemo();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual(result);
    const surface = Object.values((await runtime.inspect()).ledger.surfaces)[0];
    const query = await post(daemon.url, "/invoke", {
      surfaceId: surface.id,
      tool: "list_assignments",
    });
    expect(query.status).toBe(200);
    expect(parseWire(CapabilityResultSchema, await query.json())).toMatchObject({
      status: "completed",
      value: [expect.objectContaining({ status: "completed" })],
    });

    const mutation = await post(daemon.url, "/invoke", {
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
    const approval = await post(daemon.url, `/approvals/${pending.id}/approve`);
    expect(approval.status).toBe(200);
    expect(parseWire(ApprovalRecordSchema, await approval.json())).toMatchObject({
      status: "approved",
      result: { status: "not_implemented" },
    });
    expect(Object.keys((await runtime.inspect()).ledger.assignments)).toHaveLength(1);
  });

  it("streams timeline upserts, executes on approval, and rejects without execution", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished, {
      ...DEFAULT_CAPABILITY_POLICY,
      surfaceMutationCapabilities: ["txtbx.assignments.list"],
    });
    const surface = await runtime.publishSurface({
      format: "other",
      version: "1",
      payload: null,
      capabilities: [
        {
          name: "list",
          capability: "txtbx.assignments.list",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const events = await fetch(`${daemon.url}/events`, {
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
        timeline: { events: [eventWithItem({ type: "surface", itemId: surface.id })] },
      },
    });

    const run = post(daemon.url, "/run", { prompt: "Inspect this workspace" });
    expect(await nextEvent()).toMatchObject({
      event: "timeline",
      data: eventWithItem({ type: "user.prompt", text: "Inspect this workspace" }),
    });
    const started = await nextEvent();
    expect(started.data).toMatchObject(
      eventWithItem({ type: "assignment", record: { status: "running" } }),
    );
    const finished = await nextEvent();
    const [assignment] = Object.values((await runtime.inspect()).ledger.assignments);
    expect(started.data).toMatchObject(eventWithItem({ itemId: assignment.assignment.id }));
    expect(finished.data).toMatchObject(
      eventWithItem({
        type: "assignment",
        itemId: assignment.assignment.id,
        record: { status: "completed" },
      }),
    );
    expect((await nextEvent()).data).toMatchObject(eventWithItem({ type: "surface" }));
    expect((await nextDurableEvent(nextEvent)).data).toMatchObject(
      eventWithItem({
        type: "coordinator.message",
        text: expect.stringContaining("Demo complete"),
      }),
    );
    expect((await run).status).toBe(200);

    const invoke = () => post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "list" });
    const first = await invoke();
    const [pending] = Object.values((await runtime.inspect()).ledger.approvals);
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "approval", itemId: pending.id, record: pending }),
    );
    expect((await nextEvent()).data).toMatchObject(
      eventWithItem({ type: "invocation.result", result: await first.json() }),
    );
    const [approved, duplicate] = await Promise.all([
      post(daemon.url, `/approvals/${pending.id}/approve`),
      post(daemon.url, `/approvals/${pending.id}/approve`),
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
    const rejected = await post(daemon.url, `/approvals/${rejectedId}/reject`);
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
      post(daemon.url, `/approvals/${rejectedId}/approve`),
      409,
      /already resolved/,
    );
    const snapshot = await fetch(`${daemon.url}/snapshot`);
    expect(await snapshot.json()).toMatchObject({
      ledger: { approvals: { [pending.id]: approvedRecord, [rejectedId ?? ""]: rejectedRecord } },
    });
    controller.abort();
  });

  it("streams worker transcripts and reconciles live text on reconnect", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      createScriptedDemoModels({ tokensPerSecond: 90 }),
    );
    const root = await openEvents(daemon.url, onTestFinished);
    const rootSnapshot = await root();
    const run = post(daemon.url, "/run", { prompt: "Inspect this workspace" });
    expect((await root()).data).toMatchObject(eventWithItem({ type: "user.prompt" }));
    const started = await root();
    expect(started.data).toMatchObject(
      eventWithItem({ type: "assignment", record: { status: "running" } }),
    );
    const [assignmentId] = Object.keys((await runtime.inspect()).ledger.assignments);
    const path = `/assignments/${assignmentId}`;
    const worker = await openEvents(daemon.url, onTestFinished, undefined, `${path}/events`);
    const workerSnapshot = await worker();
    expect(workerSnapshot.data).toMatchObject({ assignmentId, partial: null });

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

    const finished = await root();
    expect(finished.data).toMatchObject(
      eventWithItem({ type: "assignment", record: { status: "completed" } }),
    );
    const surface = await root();
    expect(surface.data).toMatchObject(eventWithItem({ type: "surface" }));
    const firstDelta = readDelta(await root());
    expect(firstDelta.offset).toBe(0);
    expect(firstDelta.delta.length).toBeGreaterThan(0);
    root.abort();

    const joined = await openEvents(daemon.url, onTestFinished);
    const joinedSnapshot = await joined();
    expect(parseWire(TimelineSnapshotSchema, joinedSnapshot.data)).toMatchObject({
      partial: { itemId: firstDelta.itemId, text: expect.stringMatching(/^Demo/) },
    });
    expect(await (await fetch(`${daemon.url}/snapshot`)).json()).toMatchObject({
      partial: { itemId: firstDelta.itemId },
    });
    const resumed = await openEvents(daemon.url, onTestFinished, surface.id);
    const baseline = readDelta(await resumed());
    expect(baseline).toMatchObject({ itemId: firstDelta.itemId, offset: 0 });
    const answer = await nextDurableEvent(resumed);
    expect(answer.data).toMatchObject(
      eventWithItem({
        type: "coordinator.message",
        itemId: firstDelta.itemId,
        text: expect.stringContaining("Demo complete"),
      }),
    );
    expect(await nextDurableEvent(joined)).toEqual(answer);
    expect((await run).status).toBe(200);
    joined.abort();
    resumed.abort();

    const late = await openEvents(daemon.url, onTestFinished, undefined, `${path}/events`);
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
      daemon.url,
      onTestFinished,
      lastWorkerEvent.id,
      `${path}/events`,
    );
    expect(await replay()).toEqual(workerAnswer);
    replay.abort();
    const wrongScope = await openEvents(
      daemon.url,
      onTestFinished,
      rootSnapshot.id,
      `${path}/events`,
    );
    const reset = await wrongScope();
    expect(reset.event).toBe("snapshot");
    expect(parseWire(WorkerTimelineSnapshotSchema, reset.data).reset).toBe(true);
    wrongScope.abort();
    const page = await fetch(`${daemon.url}${path}/timeline?before=${workerAnswer.id}`);
    expect(parseWire(WorkerTimelinePageSchema, await page.json())).toMatchObject({
      hasMore: false,
      events: [
        eventWithItem({ type: "worker.prompt" }),
        eventWithItem({ type: "worker.message" }),
        eventWithItem({ type: "worker.tool.result" }),
      ],
    });
    const rootPage = await fetch(`${daemon.url}/timeline`);
    expect(parseWire(TimelinePageSchema, await rootPage.json())).toMatchObject({
      events: [
        eventWithItem({ type: "user.prompt" }),
        started.data,
        finished.data,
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
      const initial = await openEvents(original.daemon.url, onTestFinished);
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

    const { daemon, runtime } = await openDaemon(
      onTestFinished,
      undefined,
      await openNodeSqliteStorage(database),
    );
    const resumed = await openEvents(daemon.url, onTestFinished, lastId);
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
    expect(await (await fetch(`${daemon.url}/timeline?before=${latest.id}`)).json()).toMatchObject({
      hasMore: false,
      events: [eventWithItem({ artifact: { title: "first" } }), replay.data],
    });
    resumed.abort();

    // A header overrides ?since= when both are provided, even if the query is invalid.
    const caughtUp = await openEvents(
      daemon.url,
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
      const reset = await openEvents(daemon.url, onTestFinished, invalid);
      expect(await reset()).toMatchObject({ event: "snapshot", data: { reset: true } });
      reset.abort();
    }
    const malformedQuery = await openEvents(
      daemon.url,
      onTestFinished,
      undefined,
      `/events?since=${encodeURIComponent(`${lastId}\n`)}`,
    );
    expect(await malformedQuery()).toMatchObject({ event: "snapshot", data: { reset: true } });
    malformedQuery.abort();
    await expectHttpError(
      fetch(`${daemon.url}/timeline?before=garbage`),
      400,
      /invalid timeline cursor/,
    );
  });

  it("resumes with ?since= and drains multiple batches before sending live text", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime, close } = await openDaemon(
      onTestFinished,
      undefined,
      undefined,
      longResponseModels(),
    );
    const initial = await openEvents(daemon.url, onTestFinished);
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
    const live = await openEvents(daemon.url, onTestFinished);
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
      daemon.url,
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
    const { daemon, runtime, close } = await openDaemon(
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
    const events = await openEvents(daemon.url, onTestFinished);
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
    const { daemon, runtime } = await openDaemon(onTestFinished, undefined, undefined, undefined, {
      shutdownGraceMs,
    });
    const { started, release } = await blockInspection(runtime);
    const request = fetch(`${daemon.url}/snapshot`, { signal: AbortSignal.timeout(2000) }).catch(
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
    const { daemon, runtime } = await openDaemon(onTestFinished);
    const { started, release, snapshot } = await blockInspection(runtime);
    const request = fetch(`${daemon.url}/snapshot`, { signal: AbortSignal.timeout(2000) });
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

  it("closes worker SSE sockets without waiting for an in-flight assignment lookup", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    await runtime.run("Create a worker");
    const [assignmentId] = Object.keys((await runtime.inspect()).ledger.assignments);
    const log = await runtime.workerTimeline(assignmentId);
    assert(log !== undefined);
    const subscribe = vi.spyOn(log, "subscribe");
    const started = latch();
    const release = latch();
    const lookup = vi.spyOn(runtime, "workerTimeline").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return log;
    });
    const request = fetch(`${daemon.url}/assignments/${assignmentId}/events`, {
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
    const { daemon, runtime } = await openDaemon(onTestFinished);
    const directory = await mkdtemp(join(tmpdir(), "txtbx-client-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "must-not-exist", "state.sqlite");
    const cli = (args: Array<string>, envUrl: string) =>
      runCli(process.execPath, [cliPath, ...args, "--db", database, "--json"], {
        env: { ...process.env, TXTBX_DAEMON_URL: envUrl },
      });
    const run = await cli(
      ["run", "--daemon-url", daemon.url, "Inspect this workspace"],
      "http://127.0.0.1:1",
    );
    expect(JSON.parse(run.stdout)).toMatchObject({ status: "done" });
    const abort = await cli(["abort"], daemon.url);
    expect(JSON.parse(abort.stdout)).toEqual({ status: "idle" });
    const inspection = await cli(["inspect"], daemon.url);
    expect(JSON.parse(inspection.stdout)).toEqual(await runtime.inspect());
    const surface = Object.values((await runtime.inspect()).ledger.surfaces)[0];
    const invoke = await cli(
      ["invoke", "--surface", surface.id, "--tool", "list_assignments"],
      daemon.url,
    );
    expect(JSON.parse(invoke.stdout)).toMatchObject({ status: "completed" });
    await expect(access(join(directory, "must-not-exist"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

async function openDaemon(
  onFinish: (cleanup: () => Promise<void>) => void,
  policy: CapabilityPolicy = DEFAULT_CAPABILITY_POLICY,
  storage: Storage = createMemoryStorage(),
  models = createScriptedDemoModels(),
  daemonOptions: Parameters<typeof startDaemon>[1] = {},
) {
  const runtime: TxtbxRuntime = await openTxtbxRuntime({
    storage,
    models,
    cwd: process.cwd(),
    coordinatorModel: DEMO_MODEL,
    policy,
    resume: "on_run",
  });
  const daemon = await startDaemon(runtime, { port: 0, ...daemonOptions }).catch(
    async (error: unknown) => {
      await runtime.close();
      throw error;
    },
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await daemon.close();
      } finally {
        await runtime.close();
      }
    })());
  onFinish(close);
  return { daemon, runtime, close };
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

function longResponseModels(responses = [fauxAssistantMessage("word ".repeat(4000))]) {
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

function post(url: string, path: string, body?: object): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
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

function eventReader(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("expected an event stream body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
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
    return { event: eventLine.slice("event: ".length), id, data };
  };
}
