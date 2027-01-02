import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { InboxDoc, ToolResultEntry } from "@earendil-works/pi-durable";
import { JsonValueSchema } from "@txtbx/protocol";
import { assert, expect, it, vi } from "vite-plus/test";
import {
  createMemoryStorage,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  LIST_INBOX_TOOL,
  LIST_WORKS_TOOL,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "../src/index.ts";
import type { TxtbxRuntime } from "../src/index.ts";

const context = BACKGROUND_CONTEXT;
const report = {
  status: "completed",
  summary: "Confirmed that both inputs are independent.",
  evidence: [],
  artifacts: [],
  uncertainties: [],
};

it("acknowledges parallel delegates while both workers run, then delivers ID-only follow-ups and reads reports", async ({
  onTestFinished,
}) => {
  const rootContinued = latch();
  const finish = [latch(), latch()];
  const answerRoot = latch();
  const started = new Set<number>();
  const models = scriptedModels(async ({ messages }) => {
    const last = messages.at(-1);
    if (workerPrompt(last)) {
      const index = last.content.includes("First objective") ? 0 : 1;
      started.add(index);
      await finish[index].promise;
      return fauxAssistantMessage(JSON.stringify(report));
    }
    if (last?.role === "toolResult" && last.toolName === DELEGATE_WORKER_TOOL) {
      rootContinued.resolve();
      await answerRoot.promise;
      return fauxAssistantMessage("I can continue while both workers run.");
    }
    if (notice(last)) {
      return call(LIST_WORKS_TOOL);
    }
    if (last?.role === "toolResult" && last.toolName === LIST_WORKS_TOOL) {
      return fauxAssistantMessage("Read the reports.");
    }
    return fauxAssistantMessage(
      ["First objective", "Second objective"].map((objective) =>
        fauxToolCall(DELEGATE_WORKER_TOOL, { objective }),
      ),
      { stopReason: "toolUse" },
    );
  });
  const runtime = await openTxtbxRuntime({
    storage: createMemoryStorage(),
    models,
    cwd: process.cwd(),
    orchestratorModel: DEMO_MODEL,
  });
  const run = runtime.run("Run two independent workers");
  onTestFinished(async () => {
    finish.forEach((gate) => gate.resolve());
    answerRoot.resolve();
    await runtime.close();
    await run.catch(() => undefined);
  });
  await rootContinued.promise;
  await expect.poll(() => started.size).toBe(2);

  const running = Object.values((await runtime.inspect()).ledger.works);
  expect(running).toHaveLength(2);
  expect(running.map(({ status, report }) => ({ status, report }))).toEqual([
    { status: "running", report: undefined },
    { status: "running", report: undefined },
  ]);
  const { entries } = await runtime.root.context(context);
  const acknowledgements = entries.filter(ToolResultEntry.is);
  expect(acknowledgements).toHaveLength(2);
  for (const entry of acknowledgements) {
    const workId = `work-${entry.byTaskId}`;
    expect(running.some(({ work }) => work.id === workId)).toBe(true);
    expect(entry.model?.[0]).toMatchObject({
      toolName: DELEGATE_WORKER_TOOL,
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ workId, status: "started" }, null, 2) }],
    });
  }
  const tasks = await workerTasks(runtime);
  expect(tasks).toHaveLength(2);
  for (const task of tasks) {
    expect(task).toMatchObject({ conversationId: runtime.root.id, background: true });
    expect(task.owner).toBeUndefined();
    const children = await runtime.root.commit(
      (tx) => tx.scanConversations({ ownerTaskId: task.id }, 2),
      context,
    );
    expect(children.items).toHaveLength(1);
    expect(
      running.some(
        ({ workerConversationId }) => workerConversationId === String(children.items[0]?.id),
      ),
    ).toBe(true);
  }

  const first = running.find(({ work }) => work.objective === "First objective");
  const second = running.find(({ work }) => work.objective === "Second objective");
  assert(first !== undefined && second !== undefined);
  const notices = [noticeText(first.work.id), noticeText(second.work.id)];
  const backlog = async () =>
    (await runtime.harness.snapshot(InboxDoc, runtime.root.id, context))?.items;
  // Both reports and notices must commit while the root is still blocked.
  finish[0].resolve();
  await expect.poll(backlog).toHaveLength(1);
  finish[1].resolve();
  await expect
    .poll(backlog)
    .toMatchObject(notices.map((content) => ({ mode: "followUp", onAbort: "keep", content })));
  const reports = running.map(({ work }) => ({
    work: { id: work.id },
    status: "completed",
    report,
  }));
  expect(Object.values((await runtime.inspect()).ledger.works)).toMatchObject(reports);
  expect(await runtime.runState()).toEqual({ active: true, queued: 2 });

  answerRoot.resolve();
  expect(await run).toMatchObject({
    status: "done",
    answer: "I can continue while both workers run.",
  });
  await runtime.waitForIdle();
  const { messages } = await runtime.root.context(context);
  expect(messages.flatMap((message) => (notice(message) ? [message.content] : []))).toEqual(
    notices,
  );
  const reads = messages.filter(
    (message) => message.role === "toolResult" && message.toolName === LIST_WORKS_TOOL,
  );
  expect(reads).toHaveLength(2);
  for (const read of reads) {
    expect(resultValue([read], LIST_WORKS_TOOL)).toMatchObject(reports);
  }
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  expect(
    (await runtime.timeline.page())?.events.flatMap(({ item }) =>
      item.type === "work" && item.record.status === "completed"
        ? [{ itemId: item.itemId, report: item.record.report }]
        : [],
    ),
  ).toEqual([
    { itemId: first.work.id, report },
    { itemId: second.work.id, report },
  ]);
});

it.for(["blocked", "failed"] as const)(
  "steers a busy orchestrator and keeps the notice when a worker reports %s",
  async (status, { onTestFinished }) => {
    const rootContinued = latch();
    const answerRoot = latch();
    const models = scriptedModels(async ({ messages }) => {
      const last = messages.at(-1);
      if (workerPrompt(last)) {
        await rootContinued.promise;
        return fauxAssistantMessage(JSON.stringify({ ...report, status }));
      }
      if (last?.role === "toolResult" && last.toolName === DELEGATE_WORKER_TOOL) {
        rootContinued.resolve();
        await answerRoot.promise;
        return fauxAssistantMessage("Finished the current step");
      }
      if (notice(last)) {
        return fauxAssistantMessage("Read the worker notice");
      }
      return call(DELEGATE_WORKER_TOOL, { objective: "Check the input" });
    });
    const runtime = await openTxtbxRuntime({
      storage: createMemoryStorage(),
      models,
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
    });
    const run = runtime.run("Delegate a check");
    onTestFinished(async () => {
      rootContinued.resolve();
      answerRoot.resolve();
      await runtime.close();
      await run.catch(() => undefined);
    });
    await expect
      .poll(async () => (await runtime.harness.snapshot(InboxDoc, runtime.root.id, context))?.items)
      .toMatchObject([{ mode: "steer", onAbort: "keep" }]);
    const [work] = Object.values((await runtime.inspect()).ledger.works);
    expect(work).toMatchObject({ status, report: { status } });
    answerRoot.resolve();
    await run;
    await runtime.waitForIdle();
    const { messages } = await runtime.root.context(context);
    expect(messages.flatMap((message) => (notice(message) ? [message.content] : []))).toEqual([
      noticeText(work.work.id, status),
    ]);
  },
);

it("replays the same delegate tool task after a crash without creating a second background task", async ({
  onTestFinished,
}) => {
  const path = await testDatabase(onTestFinished);
  const interrupted = new Error("interrupted before storing the delegate result");
  const storage = await openNodeSqliteStorage(path);
  const commit = storage.commit.bind(storage);
  vi.spyOn(storage, "commit").mockImplementation(async (batches, receive, context) => {
    if (
      batches.some((batch) =>
        batch.some((write) => write.type === "entry" && ToolResultEntry.is(write.value)),
      )
    ) {
      throw interrupted;
    }
    return commit(batches, receive, context);
  });
  const model = {
    cwd: process.cwd(),
    orchestratorModel: DEMO_MODEL,
    models: scriptedModels(({ messages }) => {
      const last = messages.at(-1);
      if (workerPrompt(last)) {
        return fauxAssistantMessage(JSON.stringify(report));
      }
      if (last?.role === "toolResult" || notice(last)) {
        return fauxAssistantMessage("Received");
      }
      return call(DELEGATE_WORKER_TOOL, { objective: "Run once" });
    }),
  };
  const original = await openTxtbxRuntime({ ...model, storage });
  const request = { requestId: "delegate-once" };
  try {
    await expect(original.run("Delegate once", request)).rejects.toThrow();
    expect(await original.harness.closed).toEqual({ kind: "failed", error: interrupted });
  } finally {
    await original.close();
  }

  const reopened = await openTxtbxRuntime({
    ...model,
    storage: await openNodeSqliteStorage(path),
    resume: false,
  });
  onTestFinished(() => reopened.close());
  const before = await workerTasks(reopened);
  expect(before).toHaveLength(1);
  expect((await reopened.root.context(context)).entries.some(ToolResultEntry.is)).toBe(false);
  expect(await reopened.run("Delegate once", request)).toMatchObject({
    status: "done",
    answer: "Received",
  });
  await reopened.waitForIdle();
  const after = await workerTasks(reopened);
  expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
  const works = Object.values((await reopened.inspect()).ledger.works);
  expect(works).toMatchObject([{ status: "completed", report }]);
  const [work] = works;
  expect(
    resultValue((await reopened.root.context(context)).messages, DELEGATE_WORKER_TOOL),
  ).toEqual({
    workId: work.work.id,
    status: "started",
  });
  const history = await reopened.timeline.page();
  expect(
    history?.events.flatMap(({ item }) => (item.type === "work" ? [item.record.status] : [])),
  ).toEqual(["running", "completed"]);
});

it("resumes a running background worker on reopen and delivers its report without another prompt", async ({
  onTestFinished,
}) => {
  const path = await testDatabase(onTestFinished);
  const options = { cwd: process.cwd(), orchestratorModel: DEMO_MODEL, resume: "on_run" as const };
  const original = await openTxtbxRuntime({
    ...options,
    storage: await openNodeSqliteStorage(path),
    models: scriptedModels(({ messages }) => {
      const last = messages.at(-1);
      if (workerPrompt(last)) {
        return fauxAssistantMessage("still running ".repeat(4000));
      }
      if (last?.role === "toolResult") {
        return fauxAssistantMessage("Worker started");
      }
      return call(DELEGATE_WORKER_TOOL, { objective: "Recover this work" });
    }, 300),
  });
  let workId: string;
  let originalTasks;
  try {
    const result = await original.run("Start a durable worker");
    expect(result).toMatchObject({ status: "done", answer: "Worker started" });
    [workId] = Object.keys(result.ledger.works);
    expect(result.ledger.works[workId]?.status).toBe("running");
    const timeline = await original.workerTimeline(workId);
    await expect.poll(() => timeline?.currentPartial()).not.toBeNull();
    expect(await original.runState()).toEqual({ active: false, queued: 0 });
    originalTasks = await workerTasks(original);
  } finally {
    await original.close();
  }

  const reopened = await openTxtbxRuntime({
    ...options,
    storage: await openNodeSqliteStorage(path),
    models: scriptedModels(({ messages }) => {
      const last = messages.at(-1);
      if (workerPrompt(last)) {
        return fauxAssistantMessage(JSON.stringify(report));
      }
      if (notice(last)) {
        return call(LIST_WORKS_TOOL);
      }
      return fauxAssistantMessage("Read the recovered report");
    }),
  });
  onTestFinished(() => reopened.close());
  // Poll the transcript rather than waiting for idle, which would itself enable scheduling.
  await expect
    .poll(async () => (await reopened.root.context(context)).messages.at(-1))
    .toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Read the recovered report" }],
    });
  const { messages } = await reopened.root.context(context);
  expect(messages.flatMap((message) => (notice(message) ? [message.content] : []))).toEqual([
    noticeText(workId),
  ]);
  expect(resultValue(messages, LIST_WORKS_TOOL)).toMatchObject([
    { work: { id: workId }, status: "completed", report },
  ]);
  expect((await workerTasks(reopened)).map(({ id }) => id)).toEqual(
    originalTasks.map(({ id }) => id),
  );
  expect(
    (await (await reopened.workerTimeline(workId))?.page())?.events.filter(
      ({ item }) => item.type === "worker.prompt",
    ),
  ).toHaveLength(1);
});

it.for(["restart cutoff", "already terminal"] as const)(
  "reconciles a worker owner on reopen: %s",
  async (scenario, { onTestFinished }) => {
    const path = await testDatabase(onTestFinished);
    const options = {
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
      resume: "on_run" as const,
    };
    const original = await openTxtbxRuntime({
      ...options,
      storage: await openNodeSqliteStorage(path),
      models: scriptedModels(({ messages }) => {
        const last = messages.at(-1);
        if (workerPrompt(last)) {
          return fauxAssistantMessage("still running ".repeat(4000));
        }
        if (last?.role === "toolResult") {
          return fauxAssistantMessage("Worker started");
        }
        return call(DELEGATE_WORKER_TOOL, { objective: "Interrupted work" });
      }, 300),
    });
    let workId: string;
    let ownerId;
    try {
      const result = await original.run("Start work");
      [workId] = Object.keys(result.ledger.works);
      expect(result.ledger.works[workId]?.status).toBe("running");
      const timeline = await original.workerTimeline(workId);
      await expect.poll(() => timeline?.currentPartial()).not.toBeNull();
      const [owner] = await workerTasks(original);
      ownerId = owner.id;
    } finally {
      await original.close();
    }

    // Seed Pi's task receipt at the fifth unclean restart, or after the fault
    // committed but before txtbx could project it. Clean close doesn't count.
    const storage = await openNodeSqliteStorage(path);
    const task = await storage.task(ownerId, context);
    assert(task?.state.status === "pending");
    const { memos: _memos, ...owner } = task;
    const alreadyFaulted = "Worker owner was interrupted.";
    expect(
      await storage.commit(
        [
          [
            {
              type: "task",
              value:
                scenario === "restart cutoff"
                  ? {
                      ...task,
                      restarts: 4,
                      state: { status: "running", checkpoint: task.state.checkpoint },
                    }
                  : {
                      ...owner,
                      state: {
                        status: "terminal",
                        outcome: { status: "faulted", error: { message: alreadyFaulted } },
                      },
                    },
            },
          ],
        ],
        () => {},
        context,
      ),
    ).toMatchObject({ kind: "stored" });

    const reopened = await openTxtbxRuntime({
      ...options,
      storage,
      models: scriptedModels(({ messages }) =>
        notice(messages.at(-1)) ? call(LIST_WORKS_TOOL) : fauxAssistantMessage("Read failure"),
      ),
    });
    onTestFinished(() => reopened.close());
    // Recovery itself must start the notice run, without a new prompt or idle wait.
    await expect
      .poll(async () => (await reopened.root.context(context)).messages.at(-1))
      .toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "Read failure" }],
      });
    expect((await workerTasks(reopened))[0]?.state).toMatchObject({
      status: "terminal",
      outcome: { status: "faulted" },
    });
    const error =
      scenario === "restart cutoff" ? expect.stringContaining("cut off 5 times") : alreadyFaulted;
    expect((await reopened.inspect()).ledger.works[workId]).toMatchObject({
      status: "failed",
      error,
    });
    expect(
      (await reopened.timeline.page())?.events.flatMap(({ item }) =>
        item.type === "work" && item.itemId === workId ? [item.record.status] : [],
      ),
    ).toEqual(["running", "failed"]);
    const { messages } = await reopened.root.context(context);
    expect(messages.flatMap((message) => (notice(message) ? [message.content] : []))).toEqual([
      noticeText(workId, "failed"),
    ]);
    expect(resultValue(messages, LIST_WORKS_TOOL)).toMatchObject([
      { work: { id: workId }, status: "failed", report: { status: "failed", summary: error } },
    ]);
    await reopened.waitForIdle();
    expect(await reopened.runState()).toEqual({ active: false, queued: 0 });
    expect(await reopened.abort()).toEqual({ status: "idle" });
  },
);

it("resumes a placed completion notice even when the worker task is already terminal", async ({
  onTestFinished,
}) => {
  const path = await testDatabase(onTestFinished);
  const options = { cwd: process.cwd(), orchestratorModel: DEMO_MODEL, resume: "on_run" as const };
  const original = await openTxtbxRuntime({
    ...options,
    storage: await openNodeSqliteStorage(path),
    models: scriptedModels(({ messages }) => {
      const last = messages.at(-1);
      if (workerPrompt(last)) {
        return fauxAssistantMessage(JSON.stringify(report));
      }
      if (notice(last)) {
        return fauxAssistantMessage("reading report ".repeat(4000));
      }
      if (last?.role === "toolResult") {
        return fauxAssistantMessage("Worker started");
      }
      return call(DELEGATE_WORKER_TOOL, { objective: "Finish before shutdown" });
    }, 300),
  });
  let workId: string;
  try {
    const result = await original.run("Start work");
    [workId] = Object.keys(result.ledger.works);
    await expect
      .poll(() => original.timeline.currentPartial())
      .toMatchObject({
        text: expect.stringMatching(/^reading report/),
      });
    expect((await workerTasks(original))[0]?.state.status).toBe("terminal");
  } finally {
    await original.close();
  }

  const reopened = await openTxtbxRuntime({
    ...options,
    storage: await openNodeSqliteStorage(path),
    models: scriptedModels(({ messages }) =>
      notice(messages.at(-1)) ? call(LIST_WORKS_TOOL) : fauxAssistantMessage("Read pending notice"),
    ),
  });
  onTestFinished(() => reopened.close());
  await expect
    .poll(async () => (await reopened.root.context(context)).messages.at(-1))
    .toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Read pending notice" }],
    });
  const { messages } = await reopened.root.context(context);
  expect(messages.flatMap((message) => (notice(message) ? [message.content] : []))).toEqual([
    noticeText(workId),
  ]);
  expect(resultValue(messages, LIST_WORKS_TOOL)).toMatchObject([{ work: { id: workId }, report }]);
});

it.for(["queued follow-up", "queued steer", "placed"] as const)(
  "resumes a %s inbox delivery notice on reopen without new input",
  async (state, { onTestFinished }) => {
    const path = await testDatabase(onTestFinished);
    const options = {
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
      resume: "on_run" as const,
    };
    const original = await openTxtbxRuntime({
      ...options,
      storage: await openNodeSqliteStorage(path),
      models: scriptedModels(() => fauxAssistantMessage("interrupted turn ".repeat(4000)), 300),
    });
    const queued = state !== "placed";
    const type = state === "queued steer" ? "instruction" : "notice";
    const input = { type, title: "Restart me", creationKey: "restart" } as const;
    let pendingTurn: Promise<unknown> | undefined;
    let item;
    try {
      if (queued) {
        pendingTurn = original.run("Hold the active turn").catch(() => undefined);
        await expect.poll(() => original.runState()).toEqual({ active: true, queued: 0 });
      }
      item = await original.createInboxItem(input);
      await expect
        .poll(() => original.timeline.currentPartial())
        .toMatchObject({
          text: expect.stringMatching(/^interrupted turn/),
        });
      expect(await original.runState()).toEqual({
        active: true,
        queued: queued ? 1 : 0,
      });
      if (queued) {
        expect(
          (await original.harness.snapshot(InboxDoc, original.root.id, context))?.items,
        ).toMatchObject([{ mode: state === "queued steer" ? "steer" : "followUp" }]);
      }
    } finally {
      await original.close();
      await pendingTurn;
    }

    const notice = `New txtbx inbox item: ${item.id}. Use list_inbox to read it.`;
    const reopened = await openTxtbxRuntime({
      ...options,
      storage: await openNodeSqliteStorage(path),
      models: scriptedModels(({ messages }) => {
        const last = messages.at(-1);
        if (last?.role === "user" && last.content === notice) {
          return call(LIST_INBOX_TOOL);
        }
        return fauxAssistantMessage(
          last?.role === "toolResult" ? "Read the inbox" : "Resumed user turn",
        );
      }),
    });
    onTestFinished(() => reopened.close());
    await expect
      .poll(async () => (await reopened.root.context(context)).messages.at(-1))
      .toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "Read the inbox" }],
      });
    const { messages } = await reopened.root.context(context);
    expect(
      messages.filter(({ role, content }) => role === "user" && content === notice),
    ).toHaveLength(1);
    expect(resultValue(messages, LIST_INBOX_TOOL)).toEqual([item]);
    expect(
      (await reopened.timeline.page())?.events.filter(({ item }) => item.type === "inbox.item"),
    ).toHaveLength(1);
  },
);

it.for(["aborted", "turn_limit"] as const)(
  "leaves a queued steered notice idle on reopen after %s until new input",
  async (reason, { onTestFinished }) => {
    const path = await testDatabase(onTestFinished);
    const options = {
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
      orchestratorMaxTurns: 1,
      resume: "on_run" as const,
    };
    const finish = latch();
    const original = await openTxtbxRuntime({
      ...options,
      storage: await openNodeSqliteStorage(path),
      models: scriptedModels(async () => {
        if (reason === "aborted") {
          return fauxAssistantMessage("Hold this turn ".repeat(4000));
        }
        await finish.promise;
        return call(LIST_WORKS_TOOL);
      }, 300),
    });
    const turn = original.run("Start a turn");
    let item;
    try {
      await expect.poll(() => original.runState()).toEqual({ active: true, queued: 0 });
      item = await original.createInboxItem({ type: "instruction", title: "Read on next input" });
      if (reason === "aborted") {
        expect(await original.abort()).toEqual({ status: "aborted" });
      } else {
        finish.resolve();
      }
      await expect(turn).resolves.toMatchObject({ status: "unanswered", reason });
      expect(await original.runState()).toEqual({ active: false, queued: 1 });
    } finally {
      finish.resolve();
      await original.close();
      await turn.catch(() => undefined);
    }

    const reopened = await openTxtbxRuntime({
      ...options,
      storage: await openNodeSqliteStorage(path),
      models: scriptedModels(() => fauxAssistantMessage("Read the notice")),
    });
    onTestFinished(() => reopened.close());
    expect((await reopened.harness.inspect(context)).scheduling).toBe("paused");
    expect(await reopened.runState()).toEqual({ active: false, queued: 1 });
    await expect(reopened.run("Resume work")).resolves.toMatchObject({ status: "done" });
    expect(await reopened.runState()).toEqual({ active: false, queued: 0 });
    expect((await reopened.root.context(context)).messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: `New txtbx inbox item: ${item.id}. Use list_inbox to read it.`,
      }),
    );
  },
);

function scriptedModels(response: FauxResponseFactory, tokensPerSecond?: number) {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Async worker test" }],
    ...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
  });
  const respond: FauxResponseFactory = (...args) => {
    faux.appendResponses([respond]);
    return response(...args);
  };
  faux.setResponses([respond]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

function call(name: string, args: Parameters<typeof fauxToolCall>[1] = {}) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function workerPrompt(message: Message | undefined): message is Message & { content: string } {
  return (
    message?.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith("You are a txtbx worker.")
  );
}

function notice(message: Message | undefined): message is Message & { content: string } {
  return (
    message?.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith("Txtbx work finished: ")
  );
}

function noticeText(workId: string, status = "completed") {
  return `Txtbx work finished: ${JSON.stringify({ workId, status })}`;
}

function resultValue(messages: ReadonlyArray<Message>, toolName: string) {
  const message = messages.findLast(
    (message) => message.role === "toolResult" && message.toolName === toolName,
  );
  assert(message?.role === "toolResult");
  expect(message.isError).toBe(false);
  return JsonValueSchema.parse(
    JSON.parse(
      message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    ),
  );
}

async function workerTasks(runtime: TxtbxRuntime) {
  return runtime.root.commit(
    async (tx) =>
      (await tx.scanTasks({ conversationId: runtime.root.id, kind: "txtbx.worker" }, 10)).items,
    context,
  );
}

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

async function testDatabase(onFinish: (cleanup: () => Promise<void>) => void) {
  const directory = await mkdtemp(join(tmpdir(), "txtbx-worker-"));
  onFinish(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "state.sqlite");
}
