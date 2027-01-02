import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { InboxDoc } from "@earendil-works/pi-durable";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { InboxItem } from "@txtbx/protocol";
import { expect, it, vi } from "vite-plus/test";
import {
  createMemoryStorage,
  DEMO_MODEL,
  InboxCreationConflictError,
  openMainChatRuntime,
} from "../src/index.ts";

const projectId = "06ab83c8-f000-4646-855b-4cdf4189b901";
const otherProjectId = "06ab83c8-f000-4646-855b-4cdf4189b902";
const relatedId = "inbox-06ab83c8-f000-4646-855b-4cdf4189b903";

it("exposes only routing, read, and main inbox tools and cannot dispatch project execution tools", async ({
  onTestFinished,
}) => {
  const { runtime, faux } = await openMain();
  onTestFinished(() => runtime.close());

  const unavailable = [
    "delegate_worker",
    "create_task",
    "update_task",
    "update_inbox_item",
    "send_to_main",
    "publish_surface",
    "read",
    "bash",
  ];
  faux.setResponses([
    ({ messages }) => {
      const tools = messages.flatMap((message) =>
        message.role === "system" ? (message.toolsAdded ?? []) : [],
      );
      expect(tools.map(({ name }) => name).sort()).toEqual([
        "create_project",
        "list_inbox",
        "list_project_inbox",
        "list_projects",
        "list_tasks",
        "mark_inbox_item_done",
        "send_to_project",
      ]);
      return fauxAssistantMessage(
        unavailable.map((name) => fauxToolCall(name, {})),
        { stopReason: "toolUse" },
      );
    },
    ({ messages }) => {
      const results = messages.filter((message) => message.role === "toolResult");
      expect(results.map(({ toolName }) => toolName).sort()).toEqual([...unavailable].sort());
      for (const { toolName, isError, content } of results) {
        expect(isError).toBe(true);
        const text = content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n");
        expect(text).toContain(`Tool ${toolName} is not available`);
      }
      return fauxAssistantMessage("Execution stays in the project");
    },
  ]);
  await expect(runtime.run("Try direct execution")).resolves.toEqual({
    status: "done",
    answer: "Execution stays in the project",
    ledger: EMPTY_LEDGER,
    surfaces: {},
  });
});

it("steers a busy main chat when the user submits a prompt with a request ID", async ({
  onTestFinished,
}) => {
  const { runtime, faux } = await openMain();
  let release: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  faux.setResponses([
    async () => {
      await finished;
      return fauxAssistantMessage("First answer");
    },
    fauxAssistantMessage("Response to the steering prompt"),
  ]);
  const active = runtime.run("Start chatting");
  onTestFinished(async () => {
    release?.();
    await runtime.close();
    await active.catch(() => undefined);
  });
  await expect.poll(() => runtime.runState()).toEqual({ active: true, queued: 0 });
  const prompt = "Switch topics";
  const queued = runtime.run(prompt, { requestId: "steering-prompt" });
  try {
    await expect
      .poll(
        async () =>
          (await runtime.harness.snapshot(InboxDoc, runtime.root.id, BACKGROUND_CONTEXT))?.items,
      )
      .toMatchObject([{ mode: "steer", content: prompt }]);
  } finally {
    release?.();
    await Promise.all([active, queued]);
  }
  await expect(queued).resolves.toMatchObject({
    status: "done",
    answer: "Response to the steering prompt",
  });
});

it("validates passive delivery and scopes replay keys to the originating project", async ({
  onTestFinished,
}) => {
  const { runtime } = await openMain();
  onTestFinished(runtime.close);
  const deliver = { creationKey: "shared", type: "notice", title: "Report", relatedId } as const;
  const first = await runtime.receiveFromProject(projectId, deliver);
  const second = await runtime.receiveFromProject(otherProjectId, deliver);
  expect(first.id).not.toBe(second.id);
  await expect(
    runtime.receiveFromProject(projectId, { ...deliver, title: " Report " }),
  ).resolves.toEqual(first);
  await expect(
    runtime.receiveFromProject(projectId, { ...deliver, relatedId: undefined }),
  ).rejects.toBeInstanceOf(InboxCreationConflictError);
  await expect(runtime.receiveFromProject("invalid-project", deliver)).rejects.toThrow();
  await expect(
    runtime.receiveFromProject(projectId, { ...deliver, creationKey: " " }),
  ).rejects.toThrow("nonblank creation key");
  await expect(
    runtime.receiveFromProject(projectId, { ...deliver, relatedId: "invalid" }),
  ).rejects.toThrow("Expected an inbox ID");
  await expect(
    runtime.receiveFromProject(
      projectId,
      { ...deliver, creationKey: "aborted" },
      AbortSignal.abort(),
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  const question = await runtime.receiveFromProject(projectId, {
    creationKey: "question",
    type: "question",
    title: "Export totals?",
  });
  expect(await runtime.listInbox()).toEqual([first, second, question]);
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  expect((await runtime.root.context(BACKGROUND_CONTEXT)).messages).toEqual([]);
  expect((await runtime.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
    "inbox.item",
    "inbox.item",
    "inbox.item",
  ]);
});

it("checks the originating project's instruction before closing a main question", async ({
  onTestFinished,
}) => {
  const createdAt = "2027-01-02T12:00:00.000Z";
  const updatedAt = "2027-01-02T12:01:00.000Z";
  let now = createdAt;
  const listProjectInbox = vi.fn<() => Promise<Array<InboxItem>>>();
  const { runtime, faux } = await openMain(listProjectInbox, () => new Date(now));
  onTestFinished(runtime.close);
  const question = await runtime.receiveFromProject(projectId, {
    creationKey: "question",
    type: "question",
    title: "Export totals?",
  });
  now = updatedAt;
  const reply: InboxItem = {
    id: relatedId,
    type: "instruction",
    title: "Export the totals",
    relatedId: question.id,
    status: "open",
    createdAt,
    updatedAt,
  };
  listProjectInbox.mockResolvedValue([reply]);
  const markDone = () =>
    fauxAssistantMessage(fauxToolCall("mark_inbox_item_done", { inboxItemId: question.id }), {
      stopReason: "toolUse",
    });
  faux.setResponses([markDone(), markDone(), fauxAssistantMessage("Answered")]);
  expect((await runtime.run("Check for an answer")).ledger.inbox).toEqual({
    [question.id]: { ...question, status: "done", updatedAt },
  });
  expect(listProjectInbox.mock.calls).toEqual([[projectId]]);
  expect(
    (await runtime.timeline.page())?.events.filter(({ item }) => item.type === "inbox.item"),
  ).toHaveLength(2);
});

async function openMain(
  listProjectInbox: (id: string) => Promise<Array<InboxItem>> = async () => [],
  now = () => new Date(),
) {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Main chat" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = await openMainChatRuntime(
    {
      storage: createMemoryStorage(),
      models,
      cwd: process.cwd(),
      orchestratorModel: DEMO_MODEL,
      now,
    },
    {
      listProjects: () => [],
      async createProject() {
        throw new Error("unexpected project creation");
      },
      listProjectInbox,
      listTasks: async () => [],
      async sendToProject() {
        throw new Error("unexpected project inbox delivery");
      },
    },
  );
  return { runtime, faux };
}
