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
import { INBOX_ITEM_STATUSES, TASK_STATUSES, TOOL_CAPABILITIES } from "@txtbx/protocol";
import type {
  CapabilityPolicy,
  JsonValue,
  ModelRef,
  InboxItem,
  SurfaceArtifact,
  TaskRecord,
  WorkRecord,
} from "@txtbx/protocol";
import { OPENUI_PROGRAM_GUIDE } from "@txtbx/surface-openui";
import { SurfaceArtifactsDoc, WorkDoc } from "./documents.ts";
import {
  createInboxItem,
  listInboxItems,
  readInboxItem,
  readInboxReference,
  updateInboxItem,
} from "./inbox.ts";
import type { MainInboxPort } from "./inbox.ts";
import { createTaskRecord, listTaskRecords, readTask, updateTaskRecord } from "./tasks.ts";
import { appendTimeline } from "./timeline.ts";
import type { PiDurableWorkerProvider } from "./worker-provider.ts";
import { listWorkRecords } from "./works.ts";

export const SEND_PROPOSAL_TOOL = "send_proposal";
export const LIST_INBOX_TOOL = "list_inbox";
export const UPDATE_INBOX_ITEM_TOOL = "update_inbox_item";
export const SEND_TO_MAIN_TOOL = "send_to_main";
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
  readonly mainInbox?: MainInboxPort;
  readonly now?: () => Date;
};

export function createOrchestratorExtension(options: OrchestratorExtensionOptions): Extension {
  const now = options.now ?? (() => new Date());
  const { mainInbox } = options;

  const listInbox = defineTool({
    name: LIST_INBOX_TOOL,
    description:
      "List all items in this project's inbox, including their IDs, types, current statuses, and related item IDs. Read the current record before acting on an inbox delivery notice.",
    parameters: obj({}),
    structuredOutputSchema: unsafe<Array<InboxItem>>(),
    replay: "safe",
    execute: async (_arguments, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.list", options.policy);
      const records = await api.commit(
        (tx) => listInboxItems(tx, options.rootConversationId()),
        context,
      );
      return structuredToolResult(records);
    },
  });

  const updateInboxItemTool = defineTool({
    name: UPDATE_INBOX_ITEM_TOOL,
    description: [
      "Change the status of an item in this project's inbox. Proposals can be open, accepted, or declined; acceptance requires a linked task. Only proposals can have a statusReason. Give one when declining; omitting it clears the reason.",
      mainInbox === undefined
        ? "Report the result of an instruction or the answer to a question in this conversation before marking it done."
        : "Deliver a related notice to main containing the instruction's final result or the question's answer before marking it done.",
      "Mark notices done after reading. Done is terminal. Title and body cannot be changed.",
    ].join(" "),
    parameters: obj({
      inboxItemId: str(),
      status: oneOf(INBOX_ITEM_STATUSES),
      statusReason: opt(str()),
    }),
    structuredOutputSchema: unsafe<InboxItem>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ inboxItemId, ...decision }, api, context) => {
      assertOrchestratorCapability("txtbx.inbox.update", options.policy);
      const rootId = options.rootConversationId();
      if (mainInbox !== undefined && decision.status === "done") {
        const item = await api.commit((tx) => readInboxItem(tx, rootId, inboxItemId), context);
        if (item.status === "done" && decision.statusReason === item.statusReason) {
          return structuredToolResult(item);
        }
        // The notice is immutable. Check it outside the local transaction.
        if (
          item.status !== "done" &&
          (item.type === "instruction" || item.type === "question") &&
          !(await mainInbox.hasResultNotice(item.id))
        ) {
          throw new TxtbxValidationError([`inbox item ${item.id} needs a delivered result notice`]);
        }
      }
      const record = await api.commit(
        (tx) => updateInboxItem(tx, rootId, inboxItemId, decision, now()),
        context,
      );
      return structuredToolResult(record);
    },
  });

  const sendToMain =
    mainInbox === undefined
      ? []
      : [
          defineTool({
            name: SEND_TO_MAIN_TOOL,
            description:
              "Deliver a question or notice to the main inbox. Use relatedId to link back to a project inbox item. A notice linked to an instruction or question is its final result or answer. For interim updates, send a related question if a user decision is needed, or an unlinked notice. Do not reply to notices. Sending does not change the referenced item's status.",
            parameters: obj({
              type: oneOf(["question", "notice"] as const),
              title: str(),
              body: opt(str()),
              relatedId: opt(str()),
            }),
            structuredOutputSchema: unsafe<InboxItem>(),
            replay: "safe",
            executionMode: "sequential",
            execute: async ({ type, title, body, relatedId }, api, context) => {
              assertOrchestratorCapability("txtbx.inbox.send_to_main", options.policy);
              const item =
                relatedId === undefined
                  ? undefined
                  : await api.commit(
                      (tx) => readInboxReference(tx, options.rootConversationId(), relatedId),
                      context,
                    );
              if (item?.type === "notice") {
                throw new TxtbxValidationError(["Cannot reply to a project inbox notice"]);
              }
              return structuredToolResult(
                await mainInbox.send(
                  type === "notice" && (item?.type === "instruction" || item?.type === "question")
                    ? { type, title, body, relatedId: item.id, result: true }
                    : { type, title, body, relatedId, creationKey: String(api.taskId) },
                  context.abortSignal,
                ),
              );
            },
          }),
        ];

  const createTask = defineTool({
    name: CREATE_TASK_TOOL,
    description:
      "Record a result to achieve as a new open task. Use inboxItemIds to optionally link proposals or instructions in this project's inbox. Omit it to create a task without links.",
    parameters: obj({ title: str(), description: opt(str()), inboxItemIds: opt(arr(str())) }),
    structuredOutputSchema: unsafe<TaskRecord>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async (args, api, context) => {
      assertOrchestratorCapability("txtbx.task.create", options.policy);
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
      "Update a task by ID. Omit fields to leave them unchanged. If supplied, inboxItemIds replaces all links and can contain only proposals and instructions in this project. An accepted proposal must keep at least one linked task. Only done tasks have a result. A done or cancelled task cannot change status.",
    parameters: obj({
      taskId: str(),
      title: opt(str()),
      description: opt(str()),
      inboxItemIds: opt(arr(str())),
      status: opt(oneOf(TASK_STATUSES)),
      result: opt(str()),
    }),
    structuredOutputSchema: unsafe<TaskRecord>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ taskId, ...changes }, api, context) => {
      assertOrchestratorCapability("txtbx.task.update", options.policy);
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
      assertOrchestratorCapability("txtbx.tasks.list", options.policy);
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
      assertOrchestratorCapability("txtbx.works.list", options.policy);
      const records = await api.commit(
        (tx) => listWorkRecords(tx, options.rootConversationId()),
        context,
      );
      return structuredToolResult(records);
    },
  });

  const delegateWorker = defineTool({
    name: DELEGATE_WORKER_TOOL,
    description:
      "Start one bounded, self-contained piece of work in an isolated worker. Returns only a start acknowledgement; read the report with list_works after the completion notice.",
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
    structuredOutputSchema: obj({ workId: str(), status: oneOf(["started"]) }),
    replay: "safe",
    executionMode: "parallel",
    execute: async (args, api, context) => {
      assertOrchestratorCapability("txtbx.worker.delegate", options.policy);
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
      await options.workerProvider.start(work, api, context);
      const started = { workId: work.id, status: "started" };
      return { ...structuredToolResult(started), details: started };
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
      assertOrchestratorCapability("txtbx.surface.publish", options.policy);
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
    tasks: [options.workerProvider.task],
    tools: [
      listInbox,
      updateInboxItemTool,
      ...sendToMain,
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
          "The orchestrator handles project inbox obligations, manages tasks, delegates work, and publishes surface artifacts. It does not execute file or shell operations itself." +
          (mainInbox === undefined
            ? ""
            : " It can deliver questions and notices to main, but cannot browse or manage main's inbox."),
      ),
    ],
  });
}

export function createWorkerExtension(options: {
  readonly rootConversation: () => Conversation;
  readonly now: () => Date;
}): Extension {
  const sendProposal = defineTool({
    name: SEND_PROPOSAL_TOOL,
    description:
      "Send an out-of-scope finding to this project's inbox as a proposal. Include only the context needed for triage. Do not expand the current assignment.",
    parameters: obj({ title: str(), body: opt(str()) }),
    structuredOutputSchema: unsafe<InboxItem>(),
    replay: "safe",
    executionMode: "sequential",
    execute: async ({ title, body }, api, context) => {
      // Commit from the child tool without joining the host admission queue: an
      // abort there may be waiting for the delegate and its children to exit.
      const record = await api.commit(
        (tx) =>
          createInboxItem(
            tx,
            {
              kind: "project",
              root: options.rootConversation(),
              input: { type: "proposal", title, body },
              creationKey: `worker-tool:${api.taskId}`,
            },
            options.now(),
          ),
        context,
      );
      return structuredToolResult(record);
    },
  });

  return defineExtension({
    name: "txtbx-worker",
    tools: [sendProposal],
    sections: [
      section(
        "txtbx-worker",
        () =>
          "This is an isolated txtbx worker conversation for one piece of delegated work. Use send_proposal for out-of-scope findings, not to expand the assignment. You cannot contact main chat or list or update inbox items. Report blockers in the JSON worker report.",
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
          const isSendProposal = call.name === SEND_PROPOSAL_TOOL;
          if (!isSendProposal && !isToolCapability(call.name)) {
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
              capability: isSendProposal ? "txtbx.inbox.send_proposal" : call.name,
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

export function structuredToolResult(value: JsonValue) {
  return {
    output: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredOutput: value,
  };
}

export function assertOrchestratorCapability(capability: string, policy?: CapabilityPolicy): void {
  const decision = decideCapability(
    {
      id: capability,
      principal: { kind: "orchestrator", id: "txtbx-orchestrator" },
      capability,
      arguments: {},
      requestedAt: new Date().toISOString(),
    },
    policy === undefined ? {} : { policy },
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
