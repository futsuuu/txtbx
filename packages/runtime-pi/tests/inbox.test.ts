import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseWire, InboxItemSchema, TaskRecordSchema } from "@txtbx/protocol";
import { expect, it } from "vite-plus/test";
import {
  SEND_PROPOSAL_TOOL,
  CREATE_TASK_TOOL,
  createMemoryStorage,
  DELEGATE_WORKER_TOOL,
  DEMO_MODEL,
  LIST_INBOX_TOOL,
  openTxtbxRuntime,
  UPDATE_INBOX_ITEM_TOOL,
  UPDATE_TASK_TOOL,
} from "../src/index.ts";

it("requires a linked task to accept a proposal and supports links in both task tools", async ({
  onTestFinished,
}) => {
  const { faux, runtime } = await openRuntime();
  onTestFinished(() => runtime.close());
  faux.setResponses([fauxAssistantMessage("Read later"), fauxAssistantMessage("Read later")]);
  const first = await runtime.createInboxItem({
    type: "proposal",
    title: "Improve export",
    body: "Export is slow",
  });
  const second = await runtime.createInboxItem({ type: "proposal", title: "Improve import" });
  await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

  let taskId = "";
  faux.setResponses([
    call(LIST_INBOX_TOOL),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, LIST_INBOX_TOOL))).toEqual([first, second]);
      return call(UPDATE_INBOX_ITEM_TOOL, { inboxItemId: first.id, status: "accepted" });
    },
    (transcript) => {
      expect(resultText(transcript, UPDATE_INBOX_ITEM_TOOL, true)).toContain(
        "must have a linked task",
      );
      return call(CREATE_TASK_TOOL, {
        title: "Speed up JSON",
        inboxItemIds: [first.id, second.id],
      });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      expect(task.inboxItemIds).toEqual([first.id, second.id]);
      taskId = task.id;
      return call(CREATE_TASK_TOOL, { title: "Measure export time" });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      expect(task.inboxItemIds).toEqual([]);
      return call(UPDATE_TASK_TOOL, { taskId: task.id, inboxItemIds: [first.id] });
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, UPDATE_TASK_TOOL))).toMatchObject({
        inboxItemIds: [first.id],
      });
      return call(UPDATE_INBOX_ITEM_TOOL, { inboxItemId: first.id, status: "accepted" });
    },
    () => call(UPDATE_INBOX_ITEM_TOOL, { inboxItemId: second.id, status: "accepted" }),
    fauxAssistantMessage("Triaged"),
  ]);
  const result = await runtime.run("Triage both proposals");
  expect(result.answer).toBe("Triaged");
  const acceptedFirst = { ...first, status: "accepted", updatedAt: expect.any(String) };
  const acceptedSecond = { ...second, status: "accepted", updatedAt: expect.any(String) };
  expect(Object.values(result.ledger.inbox)).toEqual([acceptedFirst, acceptedSecond]);
  expect(result.ledger.tasks[taskId]?.inboxItemIds).toEqual([first.id, second.id]);
  expect(
    (await runtime.timeline.page())?.events.flatMap(({ item }) =>
      item.type === "inbox.item" ? [item.record] : [],
    ),
  ).toEqual([first, second, acceptedFirst, acceptedSecond]);
});

it.for(["declined", "open"] as const)(
  "protects the last link on an accepted proposal until it becomes %s",
  async (status, { onTestFinished }) => {
    const { faux, runtime } = await openRuntime();
    onTestFinished(() => runtime.close());
    faux.setResponses([fauxAssistantMessage("Read later")]);
    const proposal = await runtime.createInboxItem({ type: "proposal", title: "Improve export" });
    await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

    let firstTaskId = "";
    let secondTaskId = "";
    faux.setResponses([
      call(CREATE_TASK_TOOL, { title: "Export task", inboxItemIds: [proposal.id] }),
      (transcript) => {
        firstTaskId = parseWire(
          TaskRecordSchema,
          JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
        ).id;
        return call(UPDATE_INBOX_ITEM_TOOL, { inboxItemId: proposal.id, status: "accepted" });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_INBOX_ITEM_TOOL))).toMatchObject({
          status: "accepted",
        });
        return call(UPDATE_TASK_TOOL, { taskId: firstTaskId, title: "Renamed", inboxItemIds: [] });
      },
      (transcript) => {
        expect(resultText(transcript, UPDATE_TASK_TOOL, true)).toContain(
          "must keep at least one linked task",
        );
        return call(CREATE_TASK_TOOL, { title: "Second task", inboxItemIds: [proposal.id] });
      },
      (transcript) => {
        secondTaskId = parseWire(
          TaskRecordSchema,
          JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
        ).id;
        return call(UPDATE_TASK_TOOL, { taskId: firstTaskId, inboxItemIds: [] });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_TASK_TOOL))).toMatchObject({
          title: "Export task",
          inboxItemIds: [],
        });
        return call(UPDATE_INBOX_ITEM_TOOL, { inboxItemId: proposal.id, status });
      },
      async (transcript) => {
        expect(JSON.parse(resultText(transcript, UPDATE_INBOX_ITEM_TOOL))).toMatchObject({
          status,
        });
        expect(
          (await runtime.listTasks()).find(({ id }) => id === secondTaskId)?.inboxItemIds,
        ).toEqual([proposal.id]);
        return call(UPDATE_TASK_TOOL, { taskId: secondTaskId, inboxItemIds: [] });
      },
      fauxAssistantMessage("Updated links"),
    ]);
    const result = await runtime.run("Triage the proposal and update its links");
    expect(result.answer).toBe("Updated links");
    expect(result.ledger.inbox[proposal.id]?.status).toBe(status);
    expect(result.ledger.tasks[secondTaskId]?.inboxItemIds).toEqual([]);
    expect(
      (await runtime.timeline.page())?.events.flatMap(({ item }) =>
        item.type === "task" ? [item.record.inboxItemIds] : [],
      ),
    ).toEqual([[proposal.id], [proposal.id], [], []]);
  },
);

it("rejects unknown proposal IDs when creating or updating a task", async ({ onTestFinished }) => {
  const { faux, runtime } = await openRuntime();
  onTestFinished(() => runtime.close());
  faux.setResponses([
    call(CREATE_TASK_TOOL, { title: "Invalid", inboxItemIds: ["constructor"] }),
    (transcript) => {
      expect(resultText(transcript, CREATE_TASK_TOOL, true)).toContain(
        "unknown inbox item: constructor",
      );
      return call(CREATE_TASK_TOOL, { title: "Standalone" });
    },
    (transcript) => {
      const task = parseWire(
        TaskRecordSchema,
        JSON.parse(resultText(transcript, CREATE_TASK_TOOL)),
      );
      return call(UPDATE_TASK_TOOL, { taskId: task.id, inboxItemIds: ["inbox-missing"] });
    },
    (transcript) => {
      expect(resultText(transcript, UPDATE_TASK_TOOL, true)).toContain(
        "unknown inbox item: inbox-missing",
      );
      return fauxAssistantMessage("Rejected both links");
    },
  ]);
  const result = await runtime.run("Try to link nonexistent proposals");
  expect(result.answer).toBe("Rejected both links");
  expect(Object.values(result.ledger.tasks)).toMatchObject([
    { title: "Standalone", inboxItemIds: [] },
  ]);
});

it("returns the current proposal on replay, including its decline reason", async ({
  onTestFinished,
}) => {
  let currentTime = new Date("2027-01-01T00:00:00Z");
  const { faux, runtime } = await openRuntime(() => currentTime);
  onTestFinished(() => runtime.close());
  faux.setResponses([fauxAssistantMessage("Read later")]);
  const submission = {
    type: "proposal" as const,
    title: "Add PDF export",
    body: "For printing",
    creationKey: "pdf-export",
  };
  const proposal = await runtime.createInboxItem(submission);
  await runtime.root.waitForIdle(BACKGROUND_CONTEXT);

  currentTime = new Date("2027-01-02T00:00:00Z");
  faux.setResponses([
    call(UPDATE_INBOX_ITEM_TOOL, {
      inboxItemId: proposal.id,
      status: "declined",
      statusReason: "Already supported",
    }),
    fauxAssistantMessage("Declined"),
  ]);
  const result = await runtime.run("Decline the duplicate proposal");
  const declined = {
    ...proposal,
    status: "declined",
    statusReason: "Already supported",
    updatedAt: currentTime.toISOString(),
  };
  expect(result.ledger.inbox[proposal.id]).toEqual(declined);
  expect(await runtime.createInboxItem({ ...submission, title: "  Add PDF export  " })).toEqual(
    declined,
  );
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  expect(
    (await runtime.timeline.page())?.events.flatMap(({ item }) =>
      item.type === "inbox.item" ? [item.record] : [],
    ),
  ).toEqual([proposal, declined]);
});

it("lets a worker with no coding grants send a proposal, then triages it in a follow-up turn", async ({
  onTestFinished,
}) => {
  const { faux, runtime, worker } = await openRuntime();
  let filed: (() => void) | undefined;
  const proposalSent = new Promise<void>((resolve) => {
    filed = resolve;
  });
  onTestFinished(async () => {
    filed?.();
    await runtime.close();
  });
  const title = "Export sometimes hangs";
  const body = "Reproduced with an empty folder";
  let inboxItemId = "";
  worker.setResponses([
    call(SEND_PROPOSAL_TOOL, { title, body }),
    async (transcript) => {
      const proposal = parseWire(
        InboxItemSchema,
        JSON.parse(resultText(transcript, SEND_PROPOSAL_TOOL)),
      );
      expect(proposal).toMatchObject({ type: "proposal", title, body, status: "open" });
      inboxItemId = proposal.id;
      expect(await runtime.listInbox()).toEqual([proposal]);
      const piInbox = await runtime.harness.snapshot(InboxDoc, runtime.root.id, BACKGROUND_CONTEXT);
      expect(piInbox?.items).toMatchObject([
        {
          mode: "followUp",
          content: `New txtbx inbox item: ${proposal.id}. Use list_inbox to read it.`,
          entry: { kind: "txtbx.inbox-item-created", data: { inboxItemId: proposal.id } },
        },
      ]);
      filed?.();
      return call(LIST_INBOX_TOOL);
    },
    (transcript) => {
      // The worker can send proposals but cannot read the project inbox.
      resultText(transcript, LIST_INBOX_TOOL, true);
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
      await proposalSent;
      expect(
        messages.some(
          (message) => message.role === "user" && String(message.content).includes(inboxItemId),
        ),
      ).toBe(false);
      return fauxAssistantMessage("Import review complete");
    },
    ({ messages }) => {
      const notice = messages.at(-1);
      assert(notice?.role === "user" && typeof notice.content === "string");
      expect(notice.content).toContain(inboxItemId);
      expect(notice.content).toContain("list_inbox");
      expect(notice.content).not.toContain(title);
      expect(notice.content).not.toContain(body);
      return call(LIST_INBOX_TOOL);
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, LIST_INBOX_TOOL))).toMatchObject([
        { id: inboxItemId, title, body },
      ]);
      return call(UPDATE_INBOX_ITEM_TOOL, {
        inboxItemId,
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
  expect(await runtime.listInbox()).toMatchObject([
    { id: inboxItemId, status: "declined", statusReason: "Duplicate" },
  ]);
});

async function openRuntime(now = () => new Date()) {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Proposal triage" }],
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
