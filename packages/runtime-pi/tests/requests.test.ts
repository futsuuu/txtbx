import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseWire, RequestRecordSchema, TaskRecordSchema } from "@txtbx/protocol";
import { expect, it } from "vite-plus/test";
import {
  CREATE_REQUEST_TOOL,
  CREATE_TASK_TOOL,
  createMemoryStorage,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  LIST_REQUESTS_TOOL,
  openTxtbxRuntime,
  UPDATE_REQUEST_TOOL,
  UPDATE_TASK_TOOL,
} from "../src/index.ts";

it("requires a linked task to accept a request and supports links in both task tools", async ({
  onTestFinished,
}) => {
  const { faux, runtime } = await openRuntime();
  onTestFinished(() => runtime.close());
  faux.setResponses([fauxAssistantMessage("Read later"), fauxAssistantMessage("Read later")]);
  const first = await runtime.createRequest({
    title: "Improve export",
    description: "Export is slow",
  });
  const second = await runtime.createRequest({ title: "Improve import" });
  await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

  let taskId = "";
  faux.setResponses([
    call(LIST_REQUESTS_TOOL),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, LIST_REQUESTS_TOOL))).toEqual([first, second]);
      return call(UPDATE_REQUEST_TOOL, { requestId: first.id, status: "accepted" });
    },
    (transcript) => {
      expect(resultText(transcript, UPDATE_REQUEST_TOOL, true)).toContain(
        "must have a linked task",
      );
      return call(CREATE_TASK_TOOL, { title: "Speed up JSON", requestIds: [first.id, second.id] });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      expect(task.requestIds).toEqual([first.id, second.id]);
      taskId = task.id;
      return call(CREATE_TASK_TOOL, { title: "Measure export time" });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      expect(task.requestIds).toEqual([]);
      return call(UPDATE_TASK_TOOL, { taskId: task.id, requestIds: [first.id] });
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, UPDATE_TASK_TOOL))).toMatchObject({
        requestIds: [first.id],
      });
      return call(UPDATE_REQUEST_TOOL, { requestId: first.id, status: "accepted" });
    },
    () => call(UPDATE_REQUEST_TOOL, { requestId: second.id, status: "accepted" }),
    fauxAssistantMessage("Triaged"),
  ]);
  const result = await runtime.run("Triage both requests");
  expect(result.answer).toBe("Triaged");
  const acceptedFirst = { ...first, status: "accepted", updatedAt: expect.any(String) };
  const acceptedSecond = { ...second, status: "accepted", updatedAt: expect.any(String) };
  expect(Object.values(result.ledger.requests)).toEqual([acceptedFirst, acceptedSecond]);
  expect(result.ledger.tasks[taskId]?.requestIds).toEqual([first.id, second.id]);
  expect(
    (await runtime.timeline.page())?.events.flatMap(({ item }) =>
      item.type === "request" ? [item.record] : [],
    ),
  ).toEqual([first, second, acceptedFirst, acceptedSecond]);
});

it.for(["declined", "open"] as const)(
  "protects the last link on an accepted request until it becomes %s",
  async (status, { onTestFinished }) => {
    const { faux, runtime } = await openRuntime();
    onTestFinished(() => runtime.close());
    faux.setResponses([fauxAssistantMessage("Read later")]);
    const request = await runtime.createRequest({ title: "Improve export" });
    await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

    let firstTaskId = "";
    let secondTaskId = "";
    faux.setResponses([
      call(CREATE_TASK_TOOL, { title: "Export task", requestIds: [request.id] }),
      (transcript) => {
        firstTaskId = parseWire(
          TaskRecordSchema,
          JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
        ).id;
        return call(UPDATE_REQUEST_TOOL, { requestId: request.id, status: "accepted" });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_REQUEST_TOOL))).toMatchObject({
          status: "accepted",
        });
        return call(UPDATE_TASK_TOOL, { taskId: firstTaskId, title: "Renamed", requestIds: [] });
      },
      (transcript) => {
        expect(resultText(transcript, UPDATE_TASK_TOOL, true)).toContain(
          "must keep at least one linked task",
        );
        return call(CREATE_TASK_TOOL, { title: "Second task", requestIds: [request.id] });
      },
      (transcript) => {
        secondTaskId = parseWire(
          TaskRecordSchema,
          JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
        ).id;
        return call(UPDATE_TASK_TOOL, { taskId: firstTaskId, requestIds: [] });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_TASK_TOOL))).toMatchObject({
          title: "Export task",
          requestIds: [],
        });
        return call(UPDATE_REQUEST_TOOL, { requestId: request.id, status });
      },
      async (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_REQUEST_TOOL))).toMatchObject({ status });
        expect(
          (await runtime.listTasks()).find(({ id }) => id === secondTaskId)?.requestIds,
        ).toEqual([request.id]);
        return call(UPDATE_TASK_TOOL, { taskId: secondTaskId, requestIds: [] });
      },
      fauxAssistantMessage("Updated links"),
    ]);
    const result = await runtime.run("Triage the request and update its links");
    expect(result.answer).toBe("Updated links");
    expect(result.ledger.requests[request.id]?.status).toBe(status);
    expect(result.ledger.tasks[secondTaskId]?.requestIds).toEqual([]);
    expect(
      (await runtime.timeline.page())?.events.flatMap(({ item }) =>
        item.type === "task" ? [item.record.requestIds] : [],
      ),
    ).toEqual([[request.id], [request.id], [], []]);
  },
);

it("rejects unknown request IDs when creating or updating a task", async ({ onTestFinished }) => {
  const { faux, runtime } = await openRuntime();
  onTestFinished(() => runtime.close());
  faux.setResponses([
    call(CREATE_TASK_TOOL, { title: "Invalid", requestIds: ["constructor"] }),
    (transcript) => {
      expect(resultText(transcript, CREATE_TASK_TOOL, true)).toContain(
        "unknown request: constructor",
      );
      return call(CREATE_TASK_TOOL, { title: "Standalone" });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      return call(UPDATE_TASK_TOOL, { taskId: task.id, requestIds: ["request-missing"] });
    },
    (transcript) => {
      expect(resultText(transcript, UPDATE_TASK_TOOL, true)).toContain(
        "unknown request: request-missing",
      );
      return fauxAssistantMessage("Rejected both links");
    },
  ]);
  const result = await runtime.run("Try to link nonexistent requests");
  expect(result.answer).toBe("Rejected both links");
  expect(Object.values(result.ledger.tasks)).toMatchObject([
    { title: "Standalone", requestIds: [] },
  ]);
});

it("returns the current request on replay, including its decline reason", async ({
  onTestFinished,
}) => {
  let currentTime = new Date("2027-01-01T00:00:00Z");
  const { faux, runtime } = await openRuntime(() => currentTime);
  onTestFinished(() => runtime.close());
  faux.setResponses([fauxAssistantMessage("Read later")]);
  const submission = {
    title: "Add PDF export",
    description: "For printing",
    requestId: "pdf-export",
  };
  const request = await runtime.createRequest(submission);
  await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

  currentTime = new Date("2027-01-02T00:00:00Z");
  faux.setResponses([
    call(UPDATE_REQUEST_TOOL, {
      requestId: request.id,
      status: "declined",
      statusReason: "Already supported",
    }),
    fauxAssistantMessage("Declined"),
  ]);
  const result = await runtime.run("Decline the duplicate request");
  const declined = {
    ...request,
    status: "declined",
    statusReason: "Already supported",
    updatedAt: currentTime.toISOString(),
  };
  expect(result.ledger.requests[request.id]).toEqual(declined);
  expect(await runtime.createRequest({ ...submission, title: "  Add PDF export  " })).toEqual(
    declined,
  );
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  expect(
    (await runtime.timeline.page())?.events.flatMap(({ item }) =>
      item.type === "request" ? [item.record] : [],
    ),
  ).toEqual([request, declined]);
});

it("lets a worker with no coding grants file a request, then triages it in a follow-up turn", async ({
  onTestFinished,
}) => {
  const { faux, runtime, worker } = await openRuntime();
  let filed: (() => void) | undefined;
  const requestFiled = new Promise<void>((resolve) => {
    filed = resolve;
  });
  onTestFinished(async () => {
    filed?.();
    await runtime.close();
  });
  const title = "Export sometimes hangs";
  const description = "Reproduced with an empty folder";
  let requestId = "";
  worker.setResponses([
    call(CREATE_REQUEST_TOOL, { title, description }),
    async (transcript) => {
      const request = parseWire(
        RequestRecordSchema,
        JSON.parse(resultText(transcript, CREATE_REQUEST_TOOL)),
      );
      expect(request).toMatchObject({ title, description, status: "open" });
      requestId = request.id;
      expect(await runtime.listRequests()).toEqual([request]);
      const inbox = await runtime.harness.snapshot(InboxDoc, runtime.root.id, BACKGROUND_CONTEXT);
      expect(inbox?.items).toMatchObject([
        { mode: "followUp", content: expect.stringContaining(request.id) },
      ]);
      filed?.();
      return call(LIST_REQUESTS_TOOL);
    },
    (transcript) => {
      // The worker can file but cannot read the project request list.
      resultText(transcript, LIST_REQUESTS_TOOL, true);
      return fauxAssistantMessage(
        JSON.stringify({
          status: "completed",
          summary: "Reviewed import",
          evidence: [],
          artifacts: [],
          uncertainties: [],
        }),
      );
    },
  ]);
  faux.setResponses([
    call(DELEGATE_WORKER_TOOL, { objective: "Review the import behavior", capabilities: [] }),
    async ({ messages }) => {
      await requestFiled;
      expect(
        messages.some(
          (message) => message.role === "user" && String(message.content).includes(requestId),
        ),
      ).toBe(false);
      return fauxAssistantMessage("Import review complete");
    },
    ({ messages }) => {
      const notice = messages.at(-1);
      assert(notice?.role === "user" && typeof notice.content === "string");
      expect(notice.content).toContain(requestId);
      expect(notice.content).toContain("list_requests");
      expect(notice.content).not.toContain(title);
      expect(notice.content).not.toContain(description);
      return call(LIST_REQUESTS_TOOL);
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, LIST_REQUESTS_TOOL))).toMatchObject([
        { id: requestId, title, description },
      ]);
      return call(UPDATE_REQUEST_TOOL, {
        requestId,
        status: "declined",
        statusReason: "Duplicate",
      });
    },
    fauxAssistantMessage("Triaged the follow-up"),
    fauxAssistantMessage("Worker report available"),
  ]);
  const result = await runtime.run("Review import");
  expect(result.answer).toBe("Import review complete");
  await runtime.waitForIdle();
  expect(Object.values((await runtime.inspect()).ledger.works)).toMatchObject([
    { status: "completed" },
  ]);
  expect(await runtime.listRequests()).toMatchObject([
    { id: requestId, status: "declined", statusReason: "Duplicate" },
  ]);
});

async function openRuntime(now = () => new Date()) {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Request triage" }],
  });
  const workerModel = { provider: "faux-worker", modelId: "test" };
  const worker = fauxProvider({
    provider: workerModel.provider,
    models: [{ id: "test", name: "Worker" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(worker.provider);
  const runtime = await openTxtbxRuntime({
    storage: createMemoryStorage(),
    models,
    cwd: process.cwd(),
    orchestratorModel: DEMO_MODEL,
    workerModel,
    now,
  });
  return { faux, runtime, worker };
}

function call(name: string, args: Parameters<typeof fauxToolCall>[1] = {}) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function resultText(
  { messages }: { messages: ReadonlyArray<Message> },
  name: string,
  isError = false,
) {
  const result = messages.findLast(
    (message) => message.role === "toolResult" && message.toolName === name,
  );
  assert(result?.role === "toolResult", `Missing ${name} tool result`);
  expect(result.isError).toBe(isError);
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}
