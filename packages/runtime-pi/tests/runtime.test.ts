import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { LiveDoc, ToolResultEntry } from "@earendil-works/pi-durable";
import { DEFAULT_CAPABILITY_POLICY } from "@txtbx/core";
import {
  createMemoryStorage,
  createScriptedDemoModels,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  LedgerDoc,
  openNodeSqliteStorage,
  openTxtbxRuntime,
  PUBLISH_SURFACE_TOOL,
  SurfaceArtifactsDoc,
} from "../src/index.ts";

describe("txtbx Pi Durable runtime", () => {
  it("persists worker and approval state separately from published surface artifacts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-runtime-"));
    const databasePath = join(directory, "state.sqlite");
    try {
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(databasePath),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
      });
      const result = await runtime.run("Inspect this workspace", { requestId: "demo-run" });
      expect(result.status).toBe("done");
      expect(result.answer).toContain("Demo complete");

      const assignments = Object.values(result.ledger.assignments);
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.status).toBe("completed");
      expect(assignments[0]?.assignment.capabilities).toEqual(["read", "bash"]);
      const assignmentId = assignments[0].assignment.id;
      const workerHistory = await (await runtime.workerTimeline(assignmentId))?.page();
      expect(workerHistory?.events.map(({ item }) => item.type)).toEqual([
        "worker.prompt",
        "worker.message",
        "worker.tool.result",
        "worker.message",
      ]);

      expect(result.ledger).not.toHaveProperty("surfaces");
      const surfaces = Object.values(result.surfaces);
      expect(surfaces).toHaveLength(1);
      const [surface] = surfaces;
      expect(surface).toMatchObject({
        format: "openui",
        createdBy: { kind: "coordinator", id: String(runtime.root.id) },
      });
      const query = await runtime.invokeSurfaceCapability({
        id: "query-1",
        principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
        capability: "txtbx.assignments.list",
        arguments: {},
        surfaceId: surface.id,
        requestedAt: new Date().toISOString(),
      });
      expect(query.status).toBe("completed");

      const mutation = await runtime.invokeSurfaceCapability({
        id: "mutation-1",
        principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
        capability: "txtbx.worker.delegate",
        arguments: { objective: "Do more work" },
        surfaceId: surface.id,
        requestedAt: new Date().toISOString(),
      });
      expect(mutation.status).toBe("approval_required");
      await runtime.close();

      const reopened = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(databasePath),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
      });
      try {
        const inspection = await reopened.inspect();
        expect(inspection.ledger).not.toHaveProperty("surfaces");
        expect(Object.keys(inspection.ledger.assignments)).toHaveLength(1);
        expect(Object.values(inspection.ledger.approvals)[0]?.status).toBe("pending");
        expect(inspection.surfaces).toEqual({ [surface.id]: surface });
        expect(
          await reopened.harness.snapshot(
            SurfaceArtifactsDoc,
            reopened.root.id,
            BACKGROUND_CONTEXT,
          ),
        ).toEqual(inspection.surfaces);
        expect((await reopened.timeline.page())?.events.map(({ item }) => item)).toContainEqual({
          type: "surface",
          itemId: surface.id,
          artifact: surface,
        });
        expect(await (await reopened.workerTimeline(assignmentId))?.page()).toEqual(workerHistory);
        await expect(
          reopened.invokeSurfaceTool(surface.id, "list_assignments"),
        ).resolves.toMatchObject({
          status: "completed",
          value: assignments,
        });
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("inspects a consistent ledger and surface index during a pending commit", async ({
    onTestFinished,
  }) => {
    const storage = createMemoryStorage();
    const runtime = await openTxtbxRuntime({
      storage,
      models: createScriptedDemoModels(),
      cwd: process.cwd(),
      coordinatorModel: DEMO_MODEL,
      resume: false,
    });
    const writeStarted = latch();
    const releaseWrite = latch();
    onTestFinished(async () => {
      releaseWrite.resolve();
      await runtime.close();
    });
    // Publication warms the surface index without creating the ledger.
    const existing = await runtime.publishSurface({ format: "test", version: "1", payload: null });
    const added = { ...existing, id: "surface-added" };
    const commit = storage.commit.bind(storage);
    vi.spyOn(storage, "commit").mockImplementationOnce(async (...args) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return commit(...args);
    });
    const write = runtime.root.commit(async (tx) => {
      const ledger = await tx.doc(LedgerDoc, runtime.root.id);
      const surfaces = await tx.doc(SurfaceArtifactsDoc, runtime.root.id);
      surfaces[added.id] = added;
      ledger.approvals["approval-list"] = {
        id: "approval-list",
        invocation: {
          id: "list",
          principal: { kind: "surface", id: existing.id, surfaceId: existing.id },
          capability: "txtbx.surfaces.list",
          arguments: {},
          requestedAt: added.createdAt,
        },
        status: "approved",
        reason: "test approval",
        createdAt: added.createdAt,
        decidedAt: added.createdAt,
        result: { status: "completed", invocationId: "list", value: [existing, added] },
      };
    }, BACKGROUND_CONTEXT);

    await Promise.race([writeStarted.promise, write]);
    // A cold ledger snapshot queues behind the write, but a cached index snapshot would not.
    const inspection = runtime.inspect();
    releaseWrite.resolve();
    await write;
    const { ledger, surfaces } = await inspection;
    expect(ledger.approvals["approval-list"]?.result).toMatchObject({ value: [existing, added] });
    expect(surfaces).toEqual({ [existing.id]: existing, [added.id]: added });
  });

  it("replays an interrupted publication without duplicating its artifact or timeline item", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-publication-recovery-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const databasePath = join(directory, "state.sqlite");
    const faux = fauxProvider({
      provider: DEMO_MODEL.provider,
      models: [{ id: DEMO_MODEL.modelId, name: "surface publisher" }],
    });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(PUBLISH_SURFACE_TOOL, { format: "test", version: "1", payload: { count: 1 } }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Published"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtimeOptions = {
      models,
      cwd: directory,
      coordinatorModel: DEMO_MODEL,
      resume: "on_run" as const,
    };
    const storage = await openNodeSqliteStorage(databasePath);
    const commit = storage.commit.bind(storage);
    const interruption = new Error("interrupted before recording the tool result");
    vi.spyOn(storage, "commit").mockImplementation(async (batches, receive, context) => {
      // Reject the result write, not the preceding artifact and timeline commit.
      if (
        batches.some((batch) =>
          batch.some((write) => write.type === "entry" && ToolResultEntry.is(write.value)),
        )
      ) {
        throw interruption;
      }
      return commit(batches, receive, context);
    });

    const original = await openTxtbxRuntime({ ...runtimeOptions, storage });
    const prompt = "Publish a surface";
    const request = { requestId: "publish-once" };
    try {
      await expect(original.run(prompt, request)).rejects.toThrow();
      expect(await original.harness.closed).toEqual({ kind: "failed", error: interruption });
    } finally {
      await original.close();
    }

    const reopened = await openTxtbxRuntime({
      ...runtimeOptions,
      storage: await openNodeSqliteStorage(databasePath),
    });
    onTestFinished(() => reopened.close());
    const { surfaces } = await reopened.inspect();
    const artifacts = Object.values(surfaces);
    expect(artifacts).toHaveLength(1);
    const [artifact] = artifacts;
    const surfaceItem = { type: "surface", itemId: artifact.id, artifact };
    const surfaceItems = async () =>
      (await reopened.timeline.page())?.events
        .map(({ item }) => item)
        .filter((item) => item.type === "surface");
    expect(await surfaceItems()).toEqual([surfaceItem]);
    expect((await reopened.root.context(BACKGROUND_CONTEXT)).entries.some(ToolResultEntry.is)).toBe(
      false,
    );

    const result = await reopened.run(prompt, request);
    expect(result).toMatchObject({ status: "done", answer: "Published" });
    expect(result.surfaces).toEqual(surfaces);
    expect(await surfaceItems()).toEqual([surfaceItem]);
    const { messages } = await reopened.root.context(BACKGROUND_CONTEXT);
    expect(messages.filter((message) => message.role === "toolResult")).toMatchObject([
      {
        toolName: PUBLISH_SURFACE_TOOL,
        isError: false,
        content: [{ type: "text", text: expect.stringContaining(artifact.id) }],
      },
    ]);
  });

  it("repairs the ledger and timeline on reopen if Pi settled an abort before txtbx recorded it", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-abort-recovery-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const faux = fauxProvider({
      provider: DEMO_MODEL.provider,
      tokensPerSecond: 300,
      models: [{ id: DEMO_MODEL.modelId, name: "slow worker" }],
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(DELEGATE_WORKER_TOOL, { objective: "Start a worker" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("slow ".repeat(4000)),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const open = async () =>
      openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models,
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
      });

    const original = await open();
    const run = original.run("Delegate").catch((error: unknown) => error);
    try {
      await expect
        .poll(async () => Object.values((await original.inspect()).ledger.assignments))
        .toMatchObject([{ status: "running" }]);
      // Simulate a stop after Pi's durable completion, before runtime.abort()
      // would have updated the ledger and timeline.
      await original.root.abort(BACKGROUND_CONTEXT);
      expect(await run).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(Object.values((await original.inspect()).ledger.assignments)).toMatchObject([
        { status: "running" },
      ]);
    } finally {
      await original.close();
      await run;
    }

    const reopened = await open();
    onTestFinished(() => reopened.close());
    const inspection = await reopened.inspect();
    expect(inspection).toMatchObject({ liveTasks: 0, queuedSubmissions: 0 });
    expect(Object.values(inspection.ledger.assignments)).toMatchObject([
      { status: "failed", error: "aborted" },
    ]);
    expect((await reopened.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
      "user.prompt",
      "assignment",
      "assignment",
      "run.aborted",
    ]);
  });

  it("keeps recovered generation text for Pi without presenting it as live", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-partial-"));
    const databasePath = join(directory, "state.sqlite");
    const open = async (word: string) => {
      const faux = fauxProvider({
        provider: DEMO_MODEL.provider,
        tokensPerSecond: 300,
        models: [{ id: DEMO_MODEL.modelId, name: "long response" }],
      });
      faux.setResponses([fauxAssistantMessage(`${word} `.repeat(4000))]);
      const models = createModels();
      models.setProvider(faux.provider);
      return openTxtbxRuntime({
        storage: await openNodeSqliteStorage(databasePath),
        models,
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        resume: "on_run",
      });
    };
    const options = { requestId: "recover-me" };
    try {
      const original = await open("old");
      const run = original.run("Stream a long response", options).catch((error: unknown) => error);
      try {
        await expect
          .poll(() => original.timeline.currentPartial())
          .toMatchObject({
            text: expect.stringMatching(/^old/),
          });
      } finally {
        await original.close();
        await run;
      }

      const reopened = await open("new");
      try {
        const live = await reopened.harness.snapshot(LiveDoc, reopened.root.id, BACKGROUND_CONTEXT);
        expect(live?.generation?.message?.content[0]).toMatchObject({
          text: expect.stringMatching(/^old/),
        });
        expect((await reopened.inspect()).partial).toBeNull();
        const snapshot = await reopened.timeline.subscribe(
          undefined,
          () => {},
          () => {},
        );
        snapshot.close();
        expect(snapshot.snapshot).toMatchObject({ reset: false, partial: null });
        const resumed = await reopened.timeline.subscribe(
          snapshot.cursor,
          () => {},
          () => {},
        );
        resumed.close();
        expect(resumed.snapshot).toBeUndefined();
        expect(reopened.timeline.currentPartial()).toBeNull();

        // A write to a different part of the same document must not republish the old partial.
        await reopened.root.commit(async (tx) => {
          (await tx.doc(LiveDoc, reopened.root.id)).compactions = [];
        }, BACKGROUND_CONTEXT);
        expect(reopened.timeline.currentPartial()).toBeNull();

        const recovery = reopened
          .run("Stream a long response", options)
          .catch((error: unknown) => error);
        try {
          await expect
            .poll(() => reopened.timeline.currentPartial())
            .toMatchObject({
              text: expect.stringMatching(/^new/),
            });
        } finally {
          await reopened.close();
          await recovery;
        }
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("pages backward in commit order and starts windows at prompts when feasible", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-history-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const runtime = await openTxtbxRuntime({
      storage: createMemoryStorage(),
      models: createScriptedDemoModels(),
      cwd: directory,
      coordinatorModel: DEMO_MODEL,
    });
    onTestFinished(() => runtime.close());
    for (let i = 0; i < 55; i += 1) {
      await runtime.publishSurface({
        format: "test",
        version: "1",
        title: String(i),
        payload: null,
      });
    }
    await runtime.run("Inspect this workspace", { requestId: "history" });
    await expect(
      runtime.run("Different prompt must not be logged", { requestId: "history" }),
    ).rejects.toThrow("requestId already used with a different prompt");

    const recent = await runtime.timeline.page();
    expect(recent?.events.map(({ item }) => item.type)).toEqual([
      "user.prompt",
      "assignment",
      "assignment",
      "surface",
      "coordinator.message",
    ]);
    expect(recent?.nextBefore).toEqual(recent?.events[0]?.cursor);
    const older = await runtime.timeline.page(recent?.nextBefore ?? undefined);
    expect(older?.events).toHaveLength(50);
    expect(older?.hasMore).toBe(true);
    const oldest = await runtime.timeline.page(older?.nextBefore ?? undefined);
    expect(oldest?.events).toHaveLength(5);
    expect(oldest?.hasMore).toBe(false);
    expect(oldest?.nextBefore).toBeNull();
    const all = [...(oldest?.events ?? []), ...(older?.events ?? []), ...(recent?.events ?? [])];
    const sequences = all.map(({ cursor }) => cursor.seq);
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
    expect(
      all.slice(0, 55).map(({ item }) => item.type === "surface" && item.artifact.title),
    ).toEqual(Array.from({ length: 55 }, (_, i) => String(i)));
  });

  it("confines worker file tools to the txtbx root, including through symlinks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-confine-"));
    const root = join(directory, "root");
    const outside = join(directory, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "top-secret-value");
    await symlink(outside, join(root, "link"));
    try {
      const faux = fauxProvider({
        provider: DEMO_MODEL.provider,
        models: [{ id: DEMO_MODEL.modelId, name: "txtbx demo", reasoning: true }],
      });
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("delegate_worker", {
            objective: "Try to read outside the root.",
            capabilities: ["read"],
            maxTurns: 8,
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("read", { path: join(outside, "secret.txt") }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxToolCall("read", { path: "link/secret.txt" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(
          JSON.stringify({
            status: "blocked",
            summary: "Both reads were blocked by path confinement.",
            evidence: [],
            artifacts: [],
            uncertainties: [],
          }),
        ),
        fauxAssistantMessage("Worker could not read outside the root."),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models,
        cwd: root,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
        policy: {
          ...DEFAULT_CAPABILITY_POLICY,
          allowedWorkerCapabilities: ["read"],
          defaultWorkerCapabilities: ["read"],
        },
      });
      const result = await runtime.run("Read the secret", { requestId: "confine-run" });
      expect(result.status).toBe("done");
      expect(JSON.stringify(result)).not.toContain("top-secret-value");
      const assignments = Object.values(result.ledger.assignments);
      expect(assignments[0]?.report?.status).toBe("blocked");
      await runtime.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rechecks current policy when approving persisted work and does not resume scheduling", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-approvals-"));
    const open = async (allowMutation: boolean) =>
      openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        policy: {
          ...DEFAULT_CAPABILITY_POLICY,
          surfaceMutationCapabilities: allowMutation ? ["txtbx.assignments.list"] : [],
        },
        resume: "on_run",
      });
    try {
      const original = await open(true);
      let approvalId: string;
      try {
        const surface = await original.publishSurface({
          format: "openui",
          version: "1",
          payload: null,
          capabilities: [
            {
              name: "query",
              capability: "txtbx.assignments.list",
              effect: "query",
              approval: "never",
            },
            {
              name: "gated",
              capability: "txtbx.assignments.list",
              effect: "mutation",
              approval: "required",
            },
          ],
        });
        await expect(original.invokeSurfaceTool(surface.id, "gated")).resolves.toMatchObject({
          status: "approval_required",
        });
        approvalId = Object.values((await original.inspect()).ledger.approvals)[0].id;
      } finally {
        await original.close();
      }

      const reopened = await open(false);
      try {
        expect((await reopened.harness.inspect(BACKGROUND_CONTEXT)).scheduling).toBe("paused");
        const resolution = await reopened.resolveApproval(approvalId, "approve");
        expect(resolution).toMatchObject({
          status: "resolved",
          approval: {
            id: approvalId,
            status: "approved",
            decidedAt: expect.any(String),
            result: { status: "denied", message: "surface mutation capability is not allowlisted" },
          },
        });
        expect((await reopened.harness.inspect(BACKGROUND_CONTEXT)).scheduling).toBe("paused");
        await expect(reopened.resolveApproval(approvalId, "reject")).resolves.toEqual({
          status: "already_resolved",
        });
        await expect(reopened.run("Inspect this workspace")).resolves.toMatchObject({
          status: "done",
        });
        expect((await reopened.harness.inspect(BACKGROUND_CONTEXT)).scheduling).toBe("running");
      } finally {
        await reopened.close();
      }

      const persisted = await open(true);
      try {
        expect((await persisted.inspect()).ledger.approvals[approvalId]).toMatchObject({
          status: "approved",
          result: { status: "denied" },
        });
      } finally {
        await persisted.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("authorizes the exact surface binding requested", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-binding-"));
    try {
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
        resume: false,
      });
      const surface = await runtime.publishSurface({
        format: "openui",
        version: "prototype-1",
        payload: { program: "root = Stack([])" },
        capabilities: [
          {
            name: "list_assignments",
            capability: "txtbx.assignments.list",
            effect: "query",
            approval: "never",
          },
          {
            name: "list_assignments_gated",
            capability: "txtbx.assignments.list",
            effect: "mutation",
            approval: "required",
          },
        ],
      });
      const invoke = (bindingName: string) =>
        runtime.invokeSurfaceCapability({
          id: `invoke-${bindingName}`,
          principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
          capability: "txtbx.assignments.list",
          arguments: {},
          surfaceId: surface.id,
          surfaceBindingName: bindingName,
          requestedAt: new Date().toISOString(),
        });
      expect((await invoke("list_assignments")).status).toBe("completed");
      // Same capability, gated binding: must not fall back to the query binding.
      expect((await invoke("list_assignments_gated")).status).toBe("denied");
      await runtime.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}
