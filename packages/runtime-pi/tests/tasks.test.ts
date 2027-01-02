import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { parseWire, TaskRecordSchema } from "@txtbx/protocol";
import { expect, it } from "vite-plus/test";
import {
  createMemoryStorage,
  CREATE_TASK_TOOL,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  LIST_TASKS_TOOL,
  LIST_WORKS_TOOL,
  openTxtbxRuntime,
  UPDATE_TASK_TOOL,
} from "../src/index.ts";

it("manages tasks through tools and delegates linked and standalone work", async ({
  onTestFinished,
}) => {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Task orchestrator" }],
  });
  const workerModel = { provider: "faux-worker", modelId: "test" };
  const worker = fauxProvider({
    provider: workerModel.provider,
    models: [{ id: "test", name: "Worker" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(worker.provider);
  const finishedReport = fauxAssistantMessage(
    JSON.stringify({
      status: "completed",
      summary: "Finished",
      evidence: [],
      artifacts: [],
      uncertainties: [],
    }),
  );
  worker.setResponses([finishedReport, finishedReport]);
  const invalidTaskId = "constructor";
  const initialTime = "2027-01-01T00:00:00.000Z";
  const updatedTime = "2027-01-02T00:00:00.000Z";
  let currentTime = initialTime;
  let createdId = "";
  faux.setResponses([
    call(CREATE_TASK_TOOL, { title: "  Ship a result  ", description: "Draft" }),
    (transcript) => {
      const created = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      expect(created).toMatchObject({
        title: "Ship a result",
        description: "Draft",
        status: "open",
      });
      createdId = created.id;
      return call(DELEGATE_WORKER_TOOL, { objective: "Invalid work", taskId: invalidTaskId });
    },
    (transcript) => {
      const failure = toolResult(transcript, DELEGATE_WORKER_TOOL);
      expect(failure.isError).toBe(true);
      expect(resultText(transcript, DELEGATE_WORKER_TOOL)).toContain(
        `unknown task: ${invalidTaskId}`,
      );
      return call(DELEGATE_WORKER_TOOL, {
        objective: "Achieve result",
        taskId: createdId,
        capabilities: [],
      });
    },
    call(DELEGATE_WORKER_TOOL, { objective: "Standalone work", capabilities: [] }),
    fauxAssistantMessage("Workers started"),
    async () => {
      await expect
        .poll(async () =>
          Object.values((await runtime.inspect()).ledger.works).map(({ status }) => status),
        )
        .toEqual(["completed", "completed"]);
      return call(LIST_WORKS_TOOL);
    },
    (transcript) => {
      const works: unknown = JSON.parse(resultText(transcript, LIST_WORKS_TOOL));
      expect(works).toMatchObject([
        { work: { objective: "Achieve result", taskId: createdId }, status: "completed" },
        { work: { objective: "Standalone work" }, status: "completed" },
      ]);
      currentTime = updatedTime;
      return call(UPDATE_TASK_TOOL, {
        taskId: createdId,
        title: "Result shipped",
        status: "done",
        description: "Final",
        result: "Delivered",
      });
    },
    call(LIST_TASKS_TOOL),
    fauxAssistantMessage("Complete"),
    fauxAssistantMessage("Both reports read"),
  ]);
  const runtime = await openTxtbxRuntime({
    storage: createMemoryStorage(),
    models,
    cwd: process.cwd(),
    orchestratorModel: DEMO_MODEL,
    workerModel,
    now: () => new Date(currentTime),
  });
  onTestFinished(() => runtime.close());
  const run = await runtime.run("Manage the result and coordinate workers");
  expect(run).toMatchObject({ status: "done", answer: "Workers started" });
  await runtime.waitForIdle();
  const { ledger } = await runtime.inspect();
  const task = ledger.tasks[createdId];
  expect(task).toEqual({
    id: createdId,
    title: "Result shipped",
    description: "Final",
    status: "done",
    inboxItemIds: [],
    result: "Delivered",
    createdAt: initialTime,
    updatedAt: updatedTime,
  });
  const transcript = await runtime.root.context(BACKGROUND_CONTEXT);
  expect(JSON.parse(resultText(transcript, UPDATE_TASK_TOOL))).toEqual(task);
  expect(JSON.parse(resultText(transcript, LIST_TASKS_TOOL))).toEqual([task]);
  const works = Object.values(ledger.works);
  expect(works).toHaveLength(2);
  expect(works.find(({ work }) => work.objective === "Standalone work")?.work).not.toHaveProperty(
    "taskId",
  );
  const taskItems = (await runtime.timeline.page())?.events
    .map(({ item }) => item)
    .filter((item) => item.type === "task");
  expect(taskItems?.map(({ itemId, record }) => [itemId, record.status])).toEqual([
    [createdId, "open"],
    [createdId, "done"],
  ]);

  const surface = await runtime.publishSurface({
    format: "test",
    version: "1",
    payload: null,
    capabilities: [
      { name: "tasks", capability: "txtbx.tasks.list", effect: "query", approval: "never" },
      { name: "change", capability: "txtbx.tasks.list", effect: "mutation", approval: "never" },
    ],
  });
  await expect(runtime.invokeSurfaceTool(surface.id, "tasks")).resolves.toMatchObject({
    status: "completed",
    value: [task],
  });
  await expect(runtime.invokeSurfaceTool(surface.id, "change")).resolves.toMatchObject({
    status: "denied",
  });
});

it.for(["done", "cancelled"] as const)(
  "rejects changing a task's status after the orchestrator sets it to %s",
  async (terminalStatus, { onTestFinished }) => {
    const faux = fauxProvider({
      provider: DEMO_MODEL.provider,
      models: [{ id: DEMO_MODEL.modelId, name: "Task orchestrator" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = await openTxtbxRuntime({
      storage: createMemoryStorage(),
      models,
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
    });
    onTestFinished(() => runtime.close());

    let taskId = "";
    faux.setResponses([
      call(CREATE_TASK_TOOL, { title: "Original task" }),
      (transcript) => {
        const task = parseWire(
          TaskRecordSchema,
          JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
        );
        taskId = task.id;
        expect(task.status).toBe("open");
        return call(UPDATE_TASK_TOOL, { taskId, status: terminalStatus });
      },
      () => call(UPDATE_TASK_TOOL, { taskId, status: "in_progress", title: "Stale title" }),
      (transcript) => {
        expect(toolResult(transcript, UPDATE_TASK_TOOL).isError).toBe(true);
        const error = resultText(transcript, UPDATE_TASK_TOOL);
        expect(error).toContain(`is ${terminalStatus}; its status cannot change`);
        expect(error).toContain("Re-read the ledger with list_tasks");
        return fauxAssistantMessage("Task already closed");
      },
    ]);
    const run = await runtime.run("Create and manage a task");
    expect(run).toMatchObject({ status: "done", answer: "Task already closed" });
    expect(run.ledger.tasks[taskId]).toMatchObject({
      title: "Original task",
      status: terminalStatus,
    });
  },
);

function call(name: string, parameters: Parameters<typeof fauxToolCall>[1] = {}) {
  return fauxAssistantMessage(fauxToolCall(name, parameters), { stopReason: "toolUse" });
}

function toolResult({ messages }: { readonly messages: ReadonlyArray<Message> }, name: string) {
  const message = messages.findLast((item) => item.role === "toolResult" && item.toolName === name);
  assert(message?.role === "toolResult", `Missing ${name} result`);
  return message;
}

function resultText(
  transcript: { readonly messages: ReadonlyArray<Message> },
  name: string,
): string {
  return toolResult(transcript, name)
    .content.flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}
