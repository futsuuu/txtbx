import {
  ListProjectsResponseSchema,
  ListInboxResponseSchema,
  parseWire,
  ProjectRecordSchema,
} from "@txtbx/protocol";
import type {
  CapabilityResult,
  CreateProjectRequest,
  InvokeRequest,
  JsonObject,
  InboxItem,
  RunRequest,
  TaskRecord,
  TxtbxAbortResult,
  TxtbxInspection,
  TxtbxRunResult,
} from "@txtbx/protocol";

export interface TxtbxClient {
  run(prompt: string, options?: { requestId?: string }): Promise<TxtbxRunResult>;
  abort(): Promise<TxtbxAbortResult>;
  inspect(): Promise<TxtbxInspection>;
  listTasks(): Promise<Array<TaskRecord>>;
  listInbox(): Promise<ReadonlyArray<InboxItem>>;
  invoke(surfaceId: string, tool: string, args: JsonObject): Promise<CapabilityResult>;
}

export function createDaemonClient(value: string) {
  const base = new URL(value);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("daemon URL must use http or https");
  }
  if (!base.pathname.endsWith("/")) {
    base.pathname += "/";
  }
  return {
    async listProjects() {
      return parseWire(ListProjectsResponseSchema, await request("projects"));
    },
    async createProject(project: CreateProjectRequest) {
      return parseWire(ProjectRecordSchema, await request("projects", project));
    },
    runMain(prompt: string, requestId?: string) {
      return run("main", prompt, requestId);
    },
    listMainInbox: () => listInbox("main"),
    forProject(projectId: string): TxtbxClient {
      const path = `projects/${encodeURIComponent(projectId)}`;
      return {
        run: (prompt, options) => run(path, prompt, options?.requestId),
        abort: () => request(`${path}/abort`, {}),
        inspect: () => request(`${path}/snapshot`),
        listTasks: () => request(`${path}/tasks`),
        listInbox: () => listInbox(path),
        invoke: (surfaceId, tool, args) =>
          request(`${path}/invoke`, { surfaceId, tool, args } satisfies InvokeRequest),
      };
    },
  };

  async function listInbox(path: string) {
    return parseWire(ListInboxResponseSchema, await request(`${path}/inbox`));
  }

  function run(path: string, prompt: string, requestId?: string): Promise<TxtbxRunResult> {
    return request(`${path}/run`, { prompt, requestId } satisfies RunRequest);
  }

  async function request<Result>(path: string, body?: object): Promise<Result> {
    const response = await fetch(
      new URL(path, base),
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    if (!response.ok) {
      const error: unknown = await response.json().catch(() => undefined);
      const message =
        typeof error === "object" &&
        error !== null &&
        "error" in error &&
        typeof error.error === "string"
          ? `: ${error.error}`
          : "";
      throw new Error(`daemon request failed (${response.status})${message}`);
    }
    // The client and daemon share the same response contracts.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (await response.json()) as Result;
  }
}
