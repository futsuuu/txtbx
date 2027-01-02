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
import { listInboxItems, readInboxItem, readInboxReference, updateInboxItem } from "./inbox.ts";

export const LIST_PROJECTS_TOOL = "list_projects";
export const CREATE_PROJECT_TOOL = "create_project";
export const MARK_INBOX_ITEM_DONE_TOOL = "mark_inbox_item_done";
export const LIST_PROJECT_INBOX_TOOL = "list_project_inbox";
export const SEND_TO_PROJECT_TOOL = "send_to_project";

export type ProjectDelivery = CreateInboxItemRequest & {
  readonly creationKey: string;
  readonly relatedId?: string | undefined;
};

export interface MainChatProjects {
  listProjects(): ReadonlyArray<ProjectRecord>;
  createProject(
    input: CreateProjectRequest,
    signal: AbortSignal | undefined,
  ): Promise<ProjectRecord>;
  listProjectInbox(projectId: string): Promise<Array<InboxItem>>;
  listTasks(projectId: string): Promise<Array<TaskRecord>>;
  listWorks(projectId: string): Promise<Array<WorkRecord>>;
  /** Commit an inbox item and its notice once per tool task or answered question. */
  sendToProject(
    projectId: string,
    input: ProjectDelivery,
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
      "Read messages delivered to main chat. Each item identifies its originating project, where any answer must be returned. Open questions need a user answer; open notices need to be read.",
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
      "Deliver a message to the project identified by projectId. Use proposal for declinable work, instruction for required action, question for an answer, and notice for information only. Return a user's answer to a project question as an instruction with relatedId set to the main question ID. Delivery is not proof of execution.",
    parameters: obj({
      projectId: str(),
      type: oneOf(INBOX_ITEM_TYPES),
      title: str(),
      body: opt(str()),
      relatedId: opt(str()),
    }),
    structuredOutputSchema: unsafe<InboxItem>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ projectId, ...input }, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.send_to_project");
      if (input.relatedId !== undefined) {
        if (input.type !== "instruction") {
          throw new TxtbxValidationError([
            "Only project instructions can reply to main inbox items",
          ]);
        }
        const relatedId = input.relatedId;
        const item = await api.commit(
          (tx) => readInboxReference(tx, rootConversationId(), relatedId),
          context,
        );
        if (item.type !== "question") {
          throw new TxtbxValidationError([
            "A project instruction can only reply to a main inbox question",
          ]);
        }
        if (item.projectId !== projectId) {
          throw new TxtbxValidationError([
            "The main inbox question belongs to a different project",
          ]);
        }
      }
      return structuredToolResult(
        await projects.sendToProject(
          projectId,
          { ...input, creationKey: input.relatedId ?? String(api.taskId) },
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
