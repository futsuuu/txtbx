import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str, unsafe } from "@earendil-works/pi-schema";
import { TxtbxValidationError } from "@txtbx/core";
import type {
  CreateProjectRequest,
  CreateInboxItemRequest,
  ProjectRecord,
  InboxItem,
  TaskRecord,
  WorkRecord,
} from "@txtbx/protocol";
import { INBOX_ITEM_TYPES } from "@txtbx/protocol";
import {
  assertOrchestratorCapability,
  LIST_INBOX_TOOL,
  LIST_TASKS_TOOL,
  LIST_WORKS_TOOL,
  structuredToolResult,
} from "./extensions.ts";
import { listInboxItems, readInboxItem, updateInboxItem } from "./inbox.ts";

export const LIST_PROJECTS_TOOL = "list_projects";
export const CREATE_PROJECT_TOOL = "create_project";
export const MARK_INBOX_ITEM_DONE_TOOL = "mark_inbox_item_done";
export const LIST_PROJECT_INBOX_TOOL = "list_project_inbox";
export const SEND_TO_PROJECT_TOOL = "send_to_project";

export interface MainChatProjects {
  listProjects(): ReadonlyArray<ProjectRecord>;
  createProject(
    input: CreateProjectRequest,
    signal: AbortSignal | undefined,
  ): Promise<ProjectRecord>;
  listProjectInbox(projectId: string): Promise<Array<InboxItem>>;
  listTasks(projectId: string): Promise<Array<TaskRecord>>;
  listWorks(projectId: string): Promise<Array<WorkRecord>>;
  /** Commit an inbox item and its notice once per tool task in the target project. */
  sendToProject(
    projectId: string,
    input: CreateInboxItemRequest & { readonly creationKey: string },
    signal: AbortSignal | undefined,
  ): Promise<InboxItem>;
}

export function createMainChatExtension(
  projects: MainChatProjects,
  { rootConversationId, now }: { rootConversationId: () => ConversationId; now: () => Date },
) {
  const listProjects = defineTool({
    name: LIST_PROJECTS_TOOL,
    description: "List registered projects, including their IDs, names, and roots.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<ProjectRecord>>(),
    replay: "safe",
    execute: async () => {
      assertOrchestratorCapability("txtbx.projects.list");
      return structuredToolResult([...projects.listProjects()]);
    },
  });
  const createProject = defineTool({
    name: CREATE_PROJECT_TOOL,
    description:
      "Register a project with a name and an existing absolute directory on the daemon host. If registration was interrupted or the root is already registered, check list_projects before retrying.",
    parameters: obj({ name: str(), root: str() }),
    structuredOutputSchema: unsafe<ProjectRecord>(),
    replay: "unsafe",
    execute: async (input, _api, context) => {
      assertOrchestratorCapability("txtbx.project.create");
      return structuredToolResult(await projects.createProject(input, context.abortSignal));
    },
  });
  const listInbox = defineTool({
    name: LIST_INBOX_TOOL,
    description:
      "Read messages delivered to main chat. Each item identifies its originating project. Open questions need a user answer; open notices need to be read.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<InboxItem>>(),
    replay: "safe",
    execute: async (_input, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.list");
      return structuredToolResult(
        await api.commit((tx) => listInboxItems(tx, rootConversationId()), context),
      );
    },
  });
  const markInboxItemDone = defineTool({
    name: MARK_INBOX_ITEM_DONE_TOOL,
    description:
      "Mark a main inbox notice as processed, or a question as answered after delivering its answer to the originating project. This cannot change a project's inbox.",
    parameters: obj({ inboxItemId: str() }),
    structuredOutputSchema: unsafe<InboxItem>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ inboxItemId }, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.update");
      const rootId = rootConversationId();
      const item = await api.commit((tx) => readInboxItem(tx, rootId, inboxItemId), context);
      if (item.projectId === undefined || (item.type !== "question" && item.type !== "notice")) {
        throw new TxtbxValidationError([`not a main inbox question or notice: ${inboxItemId}`]);
      }
      if (item.status === "done") {
        return structuredToolResult(item);
      }
      if (item.type === "question") {
        // Never hold the main transaction while reading a different runtime.
        const projectInbox = await projects.listProjectInbox(item.projectId);
        if (
          !projectInbox.some((reply) => reply.type === "instruction" && reply.relatedId === item.id)
        ) {
          throw new TxtbxValidationError([
            `main inbox question ${item.id} needs a delivered answer`,
          ]);
        }
      }
      return structuredToolResult(
        await api.commit(
          (tx) => updateInboxItem(tx, rootId, item.id, { status: "done" }, now()),
          context,
        ),
      );
    },
  });
  const listProjectInbox = defineTool({
    name: LIST_PROJECT_INBOX_TOOL,
    description: "Read-only: list inbox items for the registered project identified by projectId.",
    parameters: obj({ projectId: str() }),
    structuredOutputSchema: unsafe<Array<InboxItem>>(),
    replay: "safe",
    execute: async ({ projectId }) => {
      assertOrchestratorCapability("txtbx.inbox.list");
      return structuredToolResult(await projects.listProjectInbox(projectId));
    },
  });
  const sendToProject = defineTool({
    name: SEND_TO_PROJECT_TOOL,
    description:
      "Deliver an item to the project identified by projectId. Use proposal for declinable work, instruction for required action, question for an answer, and notice for information only. Delivery is not proof of execution.",
    parameters: obj({
      projectId: str(),
      type: oneOf(INBOX_ITEM_TYPES),
      title: str(),
      body: opt(str()),
    }),
    structuredOutputSchema: unsafe<InboxItem>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ projectId, ...input }, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.send_to_project");
      return structuredToolResult(
        await projects.sendToProject(
          projectId,
          { ...input, creationKey: String(api.taskId) },
          context.abortSignal,
        ),
      );
    },
  });
  const listTasks = defineTool({
    name: LIST_TASKS_TOOL,
    description:
      "Read-only: list task records for the registered project identified by projectId, including inbox links, statuses, and results.",
    parameters: obj({ projectId: str() }),
    structuredOutputSchema: unsafe<Array<TaskRecord>>(),
    replay: "safe",
    execute: async ({ projectId }) => {
      assertOrchestratorCapability("txtbx.tasks.list");
      return structuredToolResult(await projects.listTasks(projectId));
    },
  });
  const listWorks = defineTool({
    name: LIST_WORKS_TOOL,
    description:
      "Read-only: list work records for the registered project identified by projectId, including statuses, optional task IDs, and worker reports.",
    parameters: obj({ projectId: str() }),
    structuredOutputSchema: unsafe<Array<WorkRecord>>(),
    replay: "safe",
    execute: async ({ projectId }) => {
      assertOrchestratorCapability("txtbx.works.list");
      return structuredToolResult(await projects.listWorks(projectId));
    },
  });
  return defineExtension({
    name: "txtbx-main-chat",
    tools: [
      listProjects,
      createProject,
      listInbox,
      markInboxItemDone,
      listProjectInbox,
      sendToProject,
      listTasks,
      listWorks,
    ],
  });
}
