import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { copyJson } from "@earendil-works/chord/json";
import { defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, Extension } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str, unknown, unsafe } from "@earendil-works/pi-schema";
import {
  createSurfaceArtifact,
  decideCapability,
  isJsonValue,
  isToolCapability,
  normalizeWorkerWork,
  toJsonValue,
  TxtbxValidationError,
} from "@txtbx/core";
import { REQUEST_STATUSES, TASK_STATUSES, TOOL_CAPABILITIES } from "@txtbx/protocol";
import type {
  CapabilityPolicy,
  JsonValue,
  ModelRef,
  RequestRecord,
  SurfaceArtifact,
  TaskRecord,
  WorkerReport,
  WorkRecord,
} from "@txtbx/protocol";
import { OPENUI_PROGRAM_GUIDE } from "@txtbx/surface-openui";
import { LedgerDoc, SurfaceArtifactsDoc, WorkDoc } from "./documents.ts";
import { admitRequest, listRequestRecords, updateRequestRecord } from "./requests.ts";
import { createTaskRecord, listTaskRecords, readTask, updateTaskRecord } from "./tasks.ts";
import { appendTimeline } from "./timeline.ts";
import type { PiDurableWorkerProvider } from "./worker-provider.ts";

export const CREATE_REQUEST_TOOL = "create_request";
export const LIST_REQUESTS_TOOL = "list_requests";
export const UPDATE_REQUEST_TOOL = "update_request";
export const CREATE_TASK_TOOL = "create_task";
export const UPDATE_TASK_TOOL = "update_task";
export const LIST_TASKS_TOOL = "list_tasks";
export const LIST_WORKS_TOOL = "list_works";
export const DELEGATE_WORKER_TOOL = "delegate_worker";
export const PUBLISH_SURFACE_TOOL = "publish_surface";

export type OrchestratorExtensionOptions = {
  readonly rootConversationId: () => ConversationId;
  readonly cwd: string;
  readonly workerModel: ModelRef;
  readonly policy: CapabilityPolicy;
  readonly workerProvider: PiDurableWorkerProvider;
  readonly now?: () => Date;
};

export function createOrchestratorExtension(options: OrchestratorExtensionOptions): Extension {
  const now = options.now ?? (() => new Date());

  const listRequests = defineTool({
    name: LIST_REQUESTS_TOOL,
    description: "List all current requests in the project ledger.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<RequestRecord>>(),
    replay: "safe",
    execute: async (_arguments, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.requests.list");
      const records = await api.commit(
        (tx) => listRequestRecords(tx, options.rootConversationId()),
        context,
      );
      return structuredToolResult(records);
    },
  });

  const updateRequest = defineTool({
    name: UPDATE_REQUEST_TOOL,
    description:
      "Set a request's triage status and optional reason. Omit the reason to clear it. Acceptance requires at least one task linked to the request.",
    parameters: obj({
      requestId: str(),
      status: oneOf(REQUEST_STATUSES),
      statusReason: opt(str()),
    }),
    structuredOutputSchema: unsafe<RequestRecord>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ requestId, ...decision }, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.request.update");
      const record = await api.commit(
        (tx) => updateRequestRecord(tx, options.rootConversationId(), requestId, decision, now()),
        context,
      );
      return structuredToolResult(record);
    },
  });

  const createTask = defineTool({
    name: CREATE_TASK_TOOL,
    description: "Record a result to achieve as a new open task, optionally linked to requests.",
    parameters: obj({ title: str(), description: opt(str()), requestIds: opt(arr(str())) }),
    structuredOutputSchema: unsafe<TaskRecord>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async (args, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.task.create");
      const rootConversationId = options.rootConversationId();
      const record = await api.commit(async (tx) => {
        const id = `task-tool-${api.taskId}`;
        const existing = await readTask(tx, rootConversationId, id);
        if (existing !== undefined) {
          return existing;
        }
        return createTaskRecord(tx, rootConversationId, args, id, now());
      }, context);
      return structuredToolResult(record);
    },
  });

  const updateTask = defineTool({
    name: UPDATE_TASK_TOOL,
    description:
      "Update a task by ID. Omit fields to leave them unchanged. If supplied, requestIds replaces all links, but an accepted request must keep at least one linked task. Only done tasks have a result. A done or cancelled task cannot change status.",
    parameters: obj({
      taskId: str(),
      title: opt(str()),
      description: opt(str()),
      requestIds: opt(arr(str())),
      status: opt(oneOf(TASK_STATUSES)),
      result: opt(str()),
    }),
    structuredOutputSchema: unsafe<TaskRecord>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ taskId, ...changes }, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.task.update");
      const record = await api.commit(
        (tx) => updateTaskRecord(tx, options.rootConversationId(), taskId, changes, now()),
        context,
      );
      if (record === undefined) {
        throw new TxtbxValidationError([`unknown task: ${taskId}`]);
      }
      return structuredToolResult(record);
    },
  });

  const listTasks = defineTool({
    name: LIST_TASKS_TOOL,
    description: "List all current task records in the ledger.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<TaskRecord>>(),
    replay: "safe",
    execute: async (_arguments, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.tasks.list");
      const records = await api.commit(
        (tx) => listTaskRecords(tx, options.rootConversationId()),
        context,
      );
      return structuredToolResult(records);
    },
  });

  const listWorks = defineTool({
    name: LIST_WORKS_TOOL,
    description:
      "List current work records, including status, optional task ID, and worker reports.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<WorkRecord>>(),
    replay: "safe",
    execute: async (_arguments, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.works.list");
      const records = await api.commit(async (tx) => {
        const ledger = await tx.doc(LedgerDoc, options.rootConversationId());
        return copyJson(Object.values(ledger.works));
      }, context);
      return structuredToolResult(records);
    },
  });

  const delegateWorker = defineTool({
    name: DELEGATE_WORKER_TOOL,
    description:
      "Delegate one bounded, self-contained piece of work to an isolated worker and wait for its structured report. The orchestrator has no direct file or shell tools.",
    parameters: obj({
      objective: str({ description: "The concrete outcome the worker must produce." }),
      taskId: opt(str({ description: "ID of an existing task this work supports, if any." })),
      context: opt(
        str({
          description: "Only the context the worker needs; do not paste the whole conversation.",
        }),
      ),
      acceptanceCriteria: opt(arr(str())),
      capabilities: opt(
        arr(oneOf(TOOL_CAPABILITIES), {
          description: "Smallest sufficient tool capability set.",
        }),
      ),
      cwd: opt(
        str({ description: "Working directory relative to the txtbx root, or the root itself." }),
      ),
      maxTurns: opt(int({ minimum: 1, maximum: 200 })),
    }),
    structuredOutputSchema: unsafe<WorkerReport>(),
    replay: "safe",
    executionMode: "parallel",
    execute: async (args, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.worker.delegate");
      const work = normalizeWorkerWork(
        {
          objective: args.objective,
          ...(args.taskId === undefined ? {} : { taskId: args.taskId }),
          ...(args.context === undefined ? {} : { context: args.context }),
          ...(args.acceptanceCriteria === undefined
            ? {}
            : { acceptanceCriteria: args.acceptanceCriteria }),
          ...(args.capabilities === undefined ? {} : { capabilities: args.capabilities }),
          ...(args.maxTurns === undefined ? {} : { maxTurns: args.maxTurns }),
        },
        {
          id: `work-${api.taskId}`,
          cwd: resolveWorkerCwd(options.cwd, args.cwd),
          model: options.workerModel,
          policy: options.policy,
          now: now(),
        },
      );
      const report = await options.workerProvider.delegate(work, {
        api,
        context,
        rootConversationId: options.rootConversationId(),
      });
      return {
        output: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        structuredOutput: toJsonValue(report),
        details: { workId: work.id, status: report.status },
      };
    },
  });

  const publishSurface = defineTool({
    name: PUBLISH_SURFACE_TOOL,
    description:
      "Publish a durable UI surface. Capability bindings name what it may request through the host gateway.\n" +
      OPENUI_PROGRAM_GUIDE,
    parameters: obj({
      format: str({ description: "Surface format, for example openui." }),
      version: str({ description: "Format or program version." }),
      title: opt(str()),
      payload: unknown({ description: "JSON payload, stored without interpretation." }),
      capabilities: opt(
        arr(
          obj({
            name: str(),
            capability: str(),
            effect: oneOf(["query", "mutation"] as const),
            approval: oneOf(["never", "required"] as const),
          }),
        ),
      ),
    }),
    structuredOutputSchema: unsafe<SurfaceArtifact>(),
    replay: "safe",
    execute: async (args, api, context) => {
      assertOrchestratorCapability(options.policy, "txtbx.surface.publish");
      const rootConversationId = options.rootConversationId();
      const artifact = await api.commit(async (tx) => {
        const surfaces = await tx.doc(SurfaceArtifactsDoc, rootConversationId);
        const id = `surface-${api.taskId}`;
        const existing = surfaces[id];
        if (existing !== undefined) {
          // Detach the replayed artifact from the transaction draft.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          return copyJson(existing) as SurfaceArtifact;
        }
        const created = createSurfaceArtifact(
          {
            format: args.format,
            version: args.version,
            ...(args.title === undefined ? {} : { title: args.title }),
            payload: isJsonValue(args.payload)
              ? args.payload
              : (() => {
                  throw new TxtbxValidationError(["surface payload must be JSON"]);
                })(),
            capabilities: args.capabilities ?? [],
          },
          {
            id,
            principal: { kind: "orchestrator", id: String(rootConversationId) },
            now: now(),
          },
        );
        surfaces[id] = created;
        await appendTimeline(tx, rootConversationId, {
          type: "surface",
          itemId: id,
          artifact: created,
        });
        return created;
      }, context);
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(
              { surfaceId: artifact.id, format: artifact.format, version: artifact.version },
              null,
              2,
            ),
          },
        ],
        structuredOutput: toJsonValue(artifact),
        details: { surfaceId: artifact.id, format: artifact.format },
      };
    },
  });

  return defineExtension({
    name: "txtbx-orchestrator",
    tools: [
      listRequests,
      updateRequest,
      createTask,
      updateTask,
      listTasks,
      listWorks,
      delegateWorker,
      publishSurface,
    ],
    sections: [
      section(
        "txtbx-orchestrator",
        () =>
          "The orchestrator triages requests, manages tasks, delegates work, and publishes surface artifacts. It does not execute file or shell operations itself.",
      ),
    ],
  });
}

export function createWorkerExtension(options: {
  readonly rootConversation: () => Conversation;
  readonly now: () => Date;
}): Extension {
  const createRequest = defineTool({
    name: CREATE_REQUEST_TOOL,
    description:
      "File an out-of-scope issue for the orchestrator to triage. Include only the context needed to judge it.",
    parameters: obj({ title: str(), description: opt(str()) }),
    structuredOutputSchema: unsafe<RequestRecord>(),
    replay: "safe",
    execute: async (input, api, context) => {
      // Commit from the child tool without joining the host admission queue: an
      // abort there may be waiting for the delegate and its children to exit.
      const record = await api.commit(
        (tx) =>
          admitRequest(
            tx,
            options.rootConversation(),
            input,
            options.now(),
            `worker-tool:${api.taskId}`,
          ),
        context,
      );
      return structuredToolResult(record);
    },
  });

  return defineExtension({
    name: "txtbx-worker",
    tools: [createRequest],
    sections: [
      section(
        "txtbx-worker",
        () =>
          "This is an isolated txtbx worker conversation for one piece of delegated work. Finish with the JSON report requested in the work description.",
      ),
    ],
  });
}

export type CapabilityGuardOptions = {
  readonly policy: CapabilityPolicy;
  readonly rootCwd: string;
};

/** Fail-closed worker guard: core policy decision plus root path confinement
 * for file tools. `bash` is governed by capability policy only. */
export function createCapabilityGuardExtension(options: CapabilityGuardOptions): Extension {
  const rootCwd = resolve(options.rootCwd);
  return defineExtension({
    name: "txtbx-capability-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const isRequestCreation = call.name === CREATE_REQUEST_TOOL;
          if (!isRequestCreation && !isToolCapability(call.name)) {
            return { block: `workers may not call ${call.name}` };
          }
          const work = (await api.snapshot(WorkDoc, api.conversationId, context))?.work;
          if (work === undefined) {
            return { block: "worker has no durable work" };
          }
          const decision = decideCapability(
            {
              id: call.id,
              principal: { kind: "worker", id: work.id, workId: work.id },
              capability: isRequestCreation ? "txtbx.request.create" : call.name,
              arguments: {},
              requestedAt: new Date().toISOString(),
            },
            { policy: options.policy, workerCapabilities: work.capabilities },
          );
          if (decision.kind !== "allow") {
            return { block: decision.reason };
          }
          if (call.name === "read" || call.name === "write" || call.name === "edit") {
            const path = call.arguments.path;
            if (typeof path !== "string" || path.length === 0) {
              return { block: `${call.name} requires a path inside the txtbx root` };
            }
            if (!(await isPathInsideRoot(rootCwd, work.cwd, path))) {
              return { block: `${call.name} path escapes the txtbx root: ${path}` };
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

function structuredToolResult(value: JsonValue) {
  return {
    output: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredOutput: value,
  };
}

function assertOrchestratorCapability(policy: CapabilityPolicy, capability: string): void {
  const decision = decideCapability(
    {
      id: capability,
      principal: { kind: "orchestrator", id: "txtbx-orchestrator" },
      capability,
      arguments: {},
      requestedAt: new Date().toISOString(),
    },
    { policy },
  );
  if (decision.kind !== "allow") {
    throw new TxtbxValidationError([decision.reason]);
  }
}

async function isPathInsideRoot(
  rootCwd: string,
  workCwd: string,
  requestedPath: string,
): Promise<boolean> {
  const target = resolve(workCwd, requestedPath);
  if (!isInside(rootCwd, target)) {
    return false;
  }
  // Resolve symlinks on the nearest existing ancestor so a symlinked
  // directory inside the root cannot redirect the tool outside it.
  const realRoot = await realpath(rootCwd).catch(() => rootCwd);
  let ancestor = target;
  for (;;) {
    try {
      const realAncestor = await realpath(ancestor);
      const remainder = relative(ancestor, target);
      return isInside(realRoot, resolve(realAncestor, remainder));
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        return false;
      }
      ancestor = parent;
    }
  }
}

function isInside(root: string, target: string): boolean {
  const relation = relative(root, target);
  return (
    relation === "" ||
    (!relation.startsWith(`..${sep}`) && relation !== ".." && !isAbsolute(relation))
  );
}

function resolveWorkerCwd(rootCwd: string, requestedCwd: string | undefined): string {
  const root = resolve(rootCwd);
  const cwd = resolve(root, requestedCwd ?? ".");
  if (!isInside(root, cwd)) {
    throw new TxtbxValidationError(["worker cwd must stay inside the txtbx root directory"]);
  }
  return cwd;
}
