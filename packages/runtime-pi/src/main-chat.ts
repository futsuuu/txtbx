import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str, unsafe } from "@earendil-works/pi-schema";
import type {
  CreateProjectRequest,
  CreateRequestRequest,
  ProjectRecord,
  RequestRecord,
} from "@txtbx/protocol";
import {
  assertOrchestratorCapability,
  CREATE_REQUEST_TOOL,
  LIST_REQUESTS_TOOL,
  structuredToolResult,
} from "./extensions.ts";

export const LIST_PROJECTS_TOOL = "list_projects";
export const CREATE_PROJECT_TOOL = "create_project";

export interface MainChatProjects {
  listProjects(): ReadonlyArray<ProjectRecord>;
  createProject(
    input: CreateProjectRequest,
    signal: AbortSignal | undefined,
  ): Promise<ProjectRecord>;
  listRequests(projectId: string): Promise<Array<RequestRecord>>;
  /** Admit a request and its notice once per tool task in the target project. */
  createRequest(
    projectId: string,
    input: CreateRequestRequest & { readonly requestId: string },
    signal: AbortSignal | undefined,
  ): Promise<RequestRecord>;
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
  const listRequests = defineTool({
    name: LIST_REQUESTS_TOOL,
    description: "List current requests in a registered project by project ID.",
    parameters: obj({ projectId: str() }),
    structuredOutputSchema: unsafe<Array<RequestRecord>>(),
    replay: "safe",
    execute: async ({ projectId }) => {
      assertOrchestratorCapability("txtbx.requests.list");
      return structuredToolResult(await projects.listRequests(projectId));
    },
  });
  const createRequest = defineTool({
    name: CREATE_REQUEST_TOOL,
    description: "File a request for a registered project's orchestrator by project ID.",
    parameters: obj({ projectId: str(), title: str(), description: opt(str()) }),
    structuredOutputSchema: unsafe<RequestRecord>(),
    replay: "safe",
    execute: async ({ projectId, ...input }, api, context) => {
      assertOrchestratorCapability("txtbx.request.create");
      return structuredToolResult(
        await projects.createRequest(
          projectId,
          { ...input, requestId: String(api.taskId) },
          context.abortSignal,
        ),
      );
    },
  });
  return defineExtension({
    name: "txtbx-main-chat",
    tools: [listProjects, createProject, listRequests, createRequest],
  });
}
