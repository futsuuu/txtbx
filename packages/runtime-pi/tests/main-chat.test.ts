import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import { expect, it } from "vite-plus/test";
import { createMemoryStorage, DEMO_MODEL, openMainChatRuntime } from "../src/index.ts";

it("exposes only routing and read tools and cannot dispatch project execution tools", async ({
  onTestFinished,
}) => {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    models: [{ id: DEMO_MODEL.modelId, name: "Main chat" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = await openMainChatRuntime(
    { storage: createMemoryStorage(), models, cwd: process.cwd(), orchestratorModel: DEMO_MODEL },
    {
      listProjects: () => [],
      async createProject() {
        throw new Error("unexpected project creation");
      },
      listProjectInbox: async () => [],
      listTasks: async () => [],
      listWorks: async () => [],
      async sendToProject() {
        throw new Error("unexpected proposal delivery");
      },
    },
  );
  onTestFinished(() => runtime.close());

  const unavailable = [
    "delegate_worker",
    "create_task",
    "update_task",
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
        "list_project_inbox",
        "list_projects",
        "list_tasks",
        "list_works",
        "send_to_project",
      ]);
      return fauxAssistantMessage(
        unavailable.map((name) => fauxToolCall(name, {})),
        {
          stopReason: "toolUse",
        },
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
