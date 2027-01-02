import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str, unsafe } from "@earendil-works/pi-schema";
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
  LIST_TASKS_TOOL,
  LIST_WORKS_TOOL,
  structuredToolResult,
} from "./extensions.ts";

export const LIST_PROJECTS_TOOL = "list_projects";
export const CREATE_PROJECT_TOOL = "create_project";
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

export function createMainChatExtension(projects: MainChatProjects) {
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
  const listProjectInbox = defineTool({
    name: LIST_PROJECT_INBOX_TOOL,
    description: "Read the current inbox of the registered project identified by projectId.",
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
    tools: [listProjects, createProject, listProjectInbox, sendToProject, listTasks, listWorks],
  });
}
