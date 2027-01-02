import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  UserEntry,
} from "@earendil-works/pi-durable";
import type {
  Conversation,
  EntryId,
  Harness as PiHarness,
  InputSubmissionDraft,
  Report,
  Storage,
  SubmissionRecord,
  Tx,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  createSurfaceArtifact,
  decideCapability,
  DEFAULT_CAPABILITY_POLICY,
  toJsonValue,
} from "@txtbx/core";
import type {
  ApprovalRecord,
  CapabilityInvocation,
  CapabilityPolicy,
  CapabilityResult,
  CreateInboxItemRequest,
  JsonObject,
  JsonValue,
  ModelRef,
  Principal,
  InboxItem,
  RunState,
  SurfaceArtifact,
  SurfaceArtifactInput,
  SurfaceArtifacts,
  SurfaceCapabilityBinding,
  SurfaceEffect,
  TaskRecord,
  ThinkingLevel,
  TimelineItem,
  TxtbxAbortResult,
  TxtbxInspection,
  TxtbxLedger,
  TxtbxRunResult,
  WorkerTimelineItem,
} from "@txtbx/protocol";
import {
  AbortProjectionDoc,
  InboxCreationKeysDoc,
  LedgerDoc,
  RunRequestsDoc,
  SurfaceArtifactsDoc,
} from "./documents.ts";
import {
  createCapabilityGuardExtension,
  createOrchestratorExtension,
  createWorkerExtension,
} from "./extensions.ts";
import { createMainChatExtension } from "./main-chat.ts";
import type { MainChatProjects } from "./main-chat.ts";
import {
  DAEMON_ORCHESTRATOR_INSTRUCTIONS,
  MAIN_CHAT_INSTRUCTIONS,
  ORCHESTRATOR_INSTRUCTIONS,
} from "./prompts.ts";
import {
  createInboxItem,
  INBOX_ITEM_CREATED_ENTRY,
  listInboxItems,
  projectResultCreationKey,
} from "./inbox.ts";
import type { MainInboxDelivery, MainInboxPort, ProjectInboxCreationOptions } from "./inbox.ts";
import { listTaskRecords } from "./tasks.ts";
import {
  appendTimeline,
  invocationResultItem,
  openTimeline,
  openWorkerTimeline,
  trackPartials,
} from "./timeline.ts";
import type { TimelineLog } from "./timeline.ts";
import {
  assistantEntryText,
  PiDurableWorkerProvider,
  WORK_FINISHED_ENTRY,
  WORKER_TASK_KIND,
} from "./worker-provider.ts";

export type TxtbxConversationOptions = {
  readonly storage: Storage;
  readonly models: Models;
  readonly cwd: string;
  readonly orchestratorModel: ModelRef;
  readonly orchestratorThinkingLevel?: ThinkingLevel;
  readonly orchestratorMaxTurns?: number;
  readonly onReport?: (report: Report) => void;
};

export type TxtbxRuntimeOptions = TxtbxConversationOptions & {
  readonly workerModel?: ModelRef;
  readonly workerThinkingLevel?: ThinkingLevel;
  readonly policy?: CapabilityPolicy;
  readonly mainInbox?: MainInboxPort;
  /** Default true. False defers scheduling; "on_run" resumes pending background activity on open. */
  readonly resume?: boolean | "on_run";
  readonly now?: () => Date;
};

export type ApprovalAction = "approve" | "reject";

export type ApprovalResolution =
  | { readonly status: "resolved"; readonly approval: ApprovalRecord }
  | { readonly status: "not_found" | "already_resolved" };

export class RunRequestConflictError extends Error {
  constructor() {
    super("requestId already used with a different prompt");
  }
}

export class LegacyRunPromptUnavailableError extends Error {
  constructor() {
    super("original prompt unavailable for legacy requestId");
  }
}

export class SurfaceToolLookupError extends Error {
  readonly target: "surface" | "tool";

  constructor(target: "surface" | "tool", name: string) {
    super(`unknown ${target}: ${name}`);
    this.target = target;
  }
}

export interface TxtbxConversation {
  readonly harness: PiHarness;
  readonly root: Conversation;
  readonly timeline: TimelineLog<TimelineItem, { ledger: TxtbxLedger }>;
  run(
    prompt: string,
    options?: {
      readonly requestId?: string;
      /** Drain background work and return the newest settled answer, if any. */
      readonly waitForIdle?: boolean;
    },
  ): Promise<TxtbxRunResult>;
  abort(): Promise<TxtbxAbortResult>;
  waitForIdle(): Promise<void>;
  runState(): Promise<RunState>;
  inspect(): Promise<TxtbxInspection>;
  listInbox(): Promise<Array<InboxItem>>;
  close(): Promise<void>;
}

export interface TxtbxMainChatRuntime extends TxtbxConversation {
  receiveFromProject(
    projectId: string,
    input: MainInboxDelivery,
    signal?: AbortSignal,
  ): Promise<InboxItem>;
  hasProjectResultNotice(projectId: string, inboxItemId: string): Promise<boolean>;
}

type ProjectOperations = {
  workerTimeline(
    workId: string,
  ): Promise<TimelineLog<WorkerTimelineItem, { workId: string }> | undefined>;
  listTasks(): Promise<Array<TaskRecord>>;
  createInboxItem(
    input: CreateInboxItemRequest,
    options?: ProjectInboxCreationOptions,
  ): Promise<InboxItem>;
  publishSurface(input: SurfaceArtifactInput, principal?: Principal): Promise<SurfaceArtifact>;
  invokeSurfaceCapability(invocation: CapabilityInvocation): Promise<CapabilityResult>;
  invokeSurfaceTool(
    surfaceId: string,
    toolName: string,
    args?: JsonObject,
    options?: { readonly effect?: SurfaceEffect; readonly passive?: boolean },
  ): Promise<CapabilityResult>;
  resolveApproval(id: string, action: ApprovalAction): Promise<ApprovalResolution>;
};

export interface TxtbxRuntime extends TxtbxConversation, ProjectOperations {}

export async function openTxtbxRuntime(options: TxtbxRuntimeOptions): Promise<TxtbxRuntime> {
  const { conversation, project } = await openRuntime(options);
  return { ...conversation, ...project };
}

export async function openMainChatRuntime(
  options: TxtbxConversationOptions & { readonly now?: () => Date },
  projects: MainChatProjects,
): Promise<TxtbxMainChatRuntime> {
  const { conversation, main } = await openRuntime(options, projects);
  return { ...conversation, ...main };
}

async function openRuntime(options: TxtbxRuntimeOptions, mainChatProjects?: MainChatProjects) {
  const context = BACKGROUND_CONTEXT;
  const cwd = resolve(options.cwd);
  const policy = options.policy ?? DEFAULT_CAPABILITY_POLICY;
  const workerModel = options.workerModel ?? options.orchestratorModel;
  const now = options.now ?? (() => new Date());

  const rootState: { conversation?: Conversation } = {};
  function rootConversation(): Conversation {
    if (rootState.conversation === undefined) {
      throw new Error("txtbx root is not open yet");
    }
    return rootState.conversation;
  }

  const registry = createRegistry();
  let workerProvider: PiDurableWorkerProvider | undefined;
  let orchestratorExtension;
  if (mainChatProjects === undefined) {
    const workerExtension = createWorkerExtension({ rootConversation, now });
    const guardExtension = createCapabilityGuardExtension({ policy, rootCwd: cwd });
    workerProvider = new PiDurableWorkerProvider({
      rootConversation,
      workerExtension,
      guardExtension,
      ...(options.workerThinkingLevel === undefined
        ? {}
        : { thinkingLevel: options.workerThinkingLevel }),
      now,
    });
    orchestratorExtension = createOrchestratorExtension({
      rootConversationId: () => rootConversation().id,
      cwd,
      workerModel,
      policy,
      workerProvider,
      now,
      ...(options.mainInbox === undefined ? {} : { mainInbox: options.mainInbox }),
    });
    registry.install(CodingTools);
    registry.install(workerExtension);
    registry.install(guardExtension);
  } else {
    orchestratorExtension = createMainChatExtension(mainChatProjects, {
      rootConversationId: () => rootConversation().id,
      now,
    });
  }
  registry.install(orchestratorExtension);

  const harness = await Harness.open(
    options.storage,
    {
      models: options.models,
      registry,
      settings: {
        extensions: [orchestratorExtension],
        toolExecution: "parallel",
        afterFailedRun: "keep",
        // Timeline text follows published progress; cap how long Pi batches it.
        progress: { persistWithinMs: 250 },
      },
      env: ({ cwd: conversationCwd }) => new NodeExecutionEnv({ cwd: conversationCwd ?? cwd }),
      ...(options.onReport === undefined ? {} : { onReport: options.onReport }),
    },
    context,
  );

  const rootAgent = {
    model: options.orchestratorModel,
    ...(options.orchestratorThinkingLevel === undefined
      ? {}
      : { thinkingLevel: options.orchestratorThinkingLevel }),
    extensions: [orchestratorExtension],
    tools: orchestratorExtension.tools ?? [],
    instructions:
      mainChatProjects !== undefined
        ? MAIN_CHAT_INSTRUCTIONS
        : options.mainInbox === undefined
          ? ORCHESTRATOR_INSTRUCTIONS
          : DAEMON_ORCHESTRATOR_INSTRUCTIONS,
    cwd,
    maxTurns: options.orchestratorMaxTurns ?? 32,
  };

  const readPartial = trackPartials(harness);
  const root = await harness.root(context, { agent: rootAgent });
  rootState.conversation = root;
  const timeline = await openTimeline(harness, root, readPartial);
  // Finish a durable abort if the process stopped mid-cascade, then project
  // the outcome before a new run can replace the failure. A restart mark by
  // itself is not a user abort and follows Pi's normal recovery path.
  const projection = await harness.snapshot(AbortProjectionDoc, root.id, context);
  const live = await harness.snapshot(LiveDoc, root.id, context);
  const interruptedTask =
    live?.run === undefined ? undefined : await harness.getTask(live.run.taskId, context);
  if (projection?.pending !== undefined) {
    await root.abort(context, { background: true });
  } else if (interruptedTask?.abortRequested && interruptedTask.abortReason !== "restart") {
    await root.abort(context);
  }
  await recordAbort();

  let admission = Promise.resolve();
  let reconciliations = Promise.resolve();
  if (workerProvider !== undefined) {
    observeWorkerFaults(workerProvider);
  }
  const runningOnOpen =
    workerProvider === undefined
      ? []
      : await root.commit(async (tx) => {
          const { works } = await tx.doc(LedgerDoc, root.id);
          return Object.keys(works).filter((id) => works[id]?.status === "running");
        }, context);

  function observeWorkerFaults(provider: PiDurableWorkerProvider) {
    harness.observeCommits({
      advance({ changes }) {
        for (const change of changes) {
          if (change.type !== "task") {
            continue;
          }
          const { value: task } = change;
          if (
            task.kind === WORKER_TASK_KIND &&
            task.conversationId === root.id &&
            task.state.status === "terminal" &&
            task.state.outcome.status !== "completed" &&
            task.state.outcome.status !== "aborted" &&
            task.input !== null &&
            typeof task.input === "object" &&
            "id" in task.input &&
            typeof task.input.id === "string"
          ) {
            // Pi can fault a worker without calling its phase or abort handler.
            // Admit the notice after the publication and any ongoing user abort.
            const workId = task.input.id;
            reconciliations = admit(() => provider.reconcile(workId, context));
            // Shutdown can interrupt this commit; the next open will check the ledger again.
            void reconciliations.catch(() => undefined);
          }
        }
      },
      end() {},
    });
  }
  let startupReconciliation: Promise<void> | undefined;
  function reconcileStartupWorks(): Promise<void> {
    // Pi allows only one admission per transaction. Each repair rechecks its row and owner.
    return (startupReconciliation ??= (async () => {
      for (const id of runningOnOpen) {
        await workerProvider?.reconcile(id, context);
      }
    })());
  }

  let deferredConfiguration: Promise<void> | undefined;
  if (
    options.resume === undefined ||
    options.resume === true ||
    (options.resume === "on_run" && (runningOnOpen.length > 0 || (await hasBackgroundRecovery())))
  ) {
    await (deferredConfiguration = root.configure(rootAgent, context));
    await reconcileStartupWorks();
    harness.resume();
  }

  // Serialize input admission with abort, not the runs themselves. In
  // particular, don't let a new run start while abort drains the old scope.
  function admit<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = admission.then(operation);
    admission = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function configureForInput(): Promise<void> {
    if (options.resume === "on_run") {
      await (deferredConfiguration ??= root.configure(rootAgent, context));
    }
    await reconcileStartupWorks();
  }

  async function waitForIdle(): Promise<void> {
    await reconcileStartupWorks();
    // A fault's repair can start a notice run after the owner becomes terminal.
    // Wait again if one was queued during the idle check.
    for (;;) {
      const repairs = reconciliations;
      await repairs;
      await root.waitForIdle(context);
      const { tasks } = await harness.inspect(context);
      if (tasks.length === 0 && repairs === reconciliations) {
        return;
      }
      await Promise.all(tasks.map(({ record }) => harness.waitForTask(record.id, context)));
    }
  }

  async function hasBackgroundRecovery(): Promise<boolean> {
    const { tasks, submissions } = await harness.inspect(context);
    if (tasks.some(({ record }) => record.kind === WORKER_TASK_KIND)) {
      return true;
    }
    return root.commit(async (tx) => {
      const piInbox = await tx.doc(InboxDoc, root.id);
      const { run } = await tx.doc(LiveDoc, root.id);
      // An idle queue left by an abort or failed run needs new input, not recovery.
      if (
        run !== undefined &&
        piInbox.items.some((item) => item.mode !== "write" && isBackgroundNotice(item.entry?.kind))
      ) {
        return true;
      }
      for (const submission of submissions) {
        if (
          submission.conversationId === root.id &&
          submission.type === "input" &&
          submission.status === "placed" &&
          isBackgroundNotice((await tx.entry(submission.entry))?.kind)
        ) {
          return true;
        }
      }
      return false;
    }, context);
  }

  function recordAbort(): Promise<boolean> {
    return root.commit(async (tx) => {
      const failure = (await tx.doc(LiveDoc, root.id)).runFailure;
      const projection = await tx.doc(AbortProjectionDoc, root.id);
      const pending = projection.pending;
      delete projection.pending;
      let abortId: string | number | undefined;
      if (failure?.reason === "aborted" && projection.taskId !== failure.taskId) {
        projection.taskId = failure.taskId;
        abortId = failure.taskId;
      } else if (pending?.workStopped) {
        abortId = pending.id;
      }
      if (abortId === undefined) {
        return false;
      }
      await appendTimeline(tx, root.id, { type: "run.aborted", itemId: `abort-${abortId}` });
      return true;
    }, context);
  }

  function readLedgerAndSurfaces() {
    // Separate snapshots can straddle a pending commit when only one document is cached.
    return root.commit(async (tx) => {
      // Detach the wire values from the transaction drafts.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const ledger = copyJson(await tx.doc(LedgerDoc, root.id)) as TxtbxLedger;
      const surfaces: SurfaceArtifacts =
        mainChatProjects === undefined
          ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            (copyJson(await tx.doc(SurfaceArtifactsDoc, root.id)) as SurfaceArtifacts)
          : {};
      return { ledger, surfaces };
    }, context);
  }

  async function invoke(
    invocation: CapabilityInvocation,
    { ledger, surfaces }: { ledger: TxtbxLedger; surfaces: SurfaceArtifacts },
    {
      binding = resolveSurfaceBinding(invocation, surfaces),
      passive = false,
      coalescePending = false,
    } = {},
  ): Promise<CapabilityResult> {
    const decision = decideCapability(invocation, {
      policy,
      ...(binding === undefined ? {} : { surfaceBinding: binding }),
    });
    const approval: ApprovalRecord | undefined =
      decision.kind === "approval_required"
        ? {
            id: `approval-${invocation.id}`,
            invocation,
            status: "pending",
            reason: decision.reason,
            createdAt: now().toISOString(),
          }
        : undefined;
    const result: CapabilityResult =
      approval !== undefined
        ? approvalRequired(approval)
        : decision.kind === "deny"
          ? denied(invocation, decision.reason)
          : executeSurfaceCapability(invocation, ledger, surfaces);
    // A renderer may read on mount, backfill, or refresh. Do not turn those reads into rows.
    if (passive && approval === undefined) {
      return result;
    }
    return root.commit(async (tx) => {
      if (approval !== undefined) {
        const draft = await tx.doc(LedgerDoc, root.id);
        if (coalescePending) {
          const args = canonicalJson(invocation.arguments);
          const existing = Object.values(draft.approvals).find(
            (record) =>
              record.status === "pending" &&
              record.invocation.surfaceId === invocation.surfaceId &&
              record.invocation.surfaceBindingName === invocation.surfaceBindingName &&
              resolveSurfaceBinding(record.invocation, surfaces) === binding &&
              isDeepStrictEqual(record.invocation.principal, invocation.principal) &&
              canonicalJson(record.invocation.arguments) === args,
          );
          if (existing !== undefined) {
            return approvalRequired(existing);
          }
        }
        draft.approvals[approval.id] = approval;
        await appendTimeline(tx, root.id, {
          type: "approval",
          itemId: approval.id,
          record: approval,
        });
      }
      await appendTimeline(tx, root.id, invocationResultItem(invocation, result));
      return result;
    }, context);
  }

  async function submitRun(prompt: string, requestId: string | undefined) {
    return admit(async () => {
      await configureForInput();
      // User prompts steer both project and main chat, with or without a retry ID.
      const input: InputSubmissionDraft = {
        type: "input",
        content: prompt,
        whenBusy: "steer",
        ...(requestId === undefined ? {} : { requestId }),
      };
      if (requestId === undefined) {
        return root.submit(input, context);
      }
      const id = await root.commit(async (tx) => {
        const requests = await tx.doc(RunRequestsDoc, root.id);
        const key = `request:${requestId}`;
        if (Object.hasOwn(requests, key)) {
          if (requests[key] !== prompt) {
            throw new RunRequestConflictError();
          }
          return root.admit(tx, input);
        }
        // Pi already deduplicated by ID before txtbx recorded the prompt. Verify
        // a legacy submission in this transaction before adopting it.
        const existing = await tx.submissionByRequest(root.id, requestId);
        if (existing !== undefined) {
          const original = await legacyPrompt(tx, existing);
          if (original === undefined) {
            throw new LegacyRunPromptUnavailableError();
          }
          if (original !== prompt) {
            throw new RunRequestConflictError();
          }
        }
        const id = existing?.id ?? (await root.admit(tx, input));
        requests[key] = prompt;
        return id;
      }, context);
      const handle = await harness.submission(id, context);
      if (handle === undefined) {
        throw new Error("admitted run submission is missing");
      }
      return handle;
    });
  }

  const conversation: TxtbxConversation = {
    harness,
    root,
    timeline,

    async run(prompt, runOptions = {}) {
      let latestAnswer: EntryId | undefined;
      // A follow-up can settle before the caller gets the first answer. Watch
      // from admission and use only settled answers, not tool calls or partials.
      const observation = runOptions.waitForIdle
        ? harness.observeCommits({
            advance({ changes }) {
              for (const change of changes) {
                if (change.type !== "submission") {
                  continue;
                }
                const { value } = change;
                if (
                  value.conversationId === root.id &&
                  value.type === "input" &&
                  value.status === "done" &&
                  (latestAnswer === undefined || value.answer > latestAnswer)
                ) {
                  latestAnswer = value.answer;
                }
              }
            },
            end() {},
          })
        : undefined;
      try {
        const submission = await submitRun(prompt, runOptions.requestId);
        const settled = await submission.wait(context);
        if (
          settled.status === "unanswered" &&
          "reason" in settled &&
          settled.reason === "aborted"
        ) {
          // Pi settles submissions before the abort response records the ledger updates.
          await admission;
        }
        if (runOptions.waitForIdle) {
          await waitForIdle();
        }
        const { ledger, surfaces } = await readLedgerAndSurfaces();
        const originalAnswer = settled.type === "input" ? settled.answer : undefined;
        const baseline = originalAnswer ?? settled.entry;
        const answerId =
          latestAnswer !== undefined && baseline !== undefined && latestAnswer > baseline
            ? latestAnswer
            : originalAnswer;
        const answer =
          answerId === undefined
            ? ""
            : assistantEntryText(
                await root.commit((tx) => tx.entry(AssistantEntry, answerId), context),
              );
        if (settled.status === "done" && settled.type === "input") {
          return { status: "done", answer, ledger, surfaces };
        }
        return {
          status: "unanswered",
          answer,
          reason:
            settled.status === "unanswered" && "reason" in settled
              ? String(settled.reason)
              : settled.status,
          ledger,
          surfaces,
        };
      } finally {
        observation?.detach();
      }
    },

    abort() {
      return admit(async () => {
        await reconcileStartupWorks();
        const pending = await root.commit(async (tx) => {
          const projection = await tx.doc(AbortProjectionDoc, root.id);
          if (projection.pending !== undefined) {
            return true;
          }
          const live = await tx.doc(LiveDoc, root.id);
          const piInbox = await tx.doc(InboxDoc, root.id);
          const { works } = await tx.doc(LedgerDoc, root.id);
          if (
            live.run === undefined &&
            !piInbox.items.some((item) => item.mode !== "write") &&
            !Object.values(works).some((record) => record.status === "running")
          ) {
            return false;
          }
          // Retain the abort intent until the cascade and its projection settle.
          projection.pending = { id: randomUUID() };
          return true;
        }, context);
        if (!pending) {
          return { status: "idle" };
        }
        const { withdrawn } = await root.abort(context, { background: true });
        const recorded = await recordAbort();
        return { status: recorded || withdrawn.length > 0 ? "aborted" : "idle" };
      });
    },

    waitForIdle,

    runState() {
      return root.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, root.id);
        const piInbox = await tx.doc(InboxDoc, root.id);
        return {
          active: live.run !== undefined,
          queued: piInbox.items.filter((item) => item.mode !== "write").length,
        };
      }, context);
    },

    async inspect() {
      const [{ ledger, surfaces }, inspection, usage, rootAgent] = await Promise.all([
        readLedgerAndSurfaces(),
        harness.inspect(context),
        harness.usage(context),
        root.agent(context),
      ]);
      return {
        rootConversationId: String(root.id),
        cwd,
        orchestratorModel: rootAgent.model ?? options.orchestratorModel,
        workerModel,
        ledger,
        surfaces,
        liveTasks: inspection.tasks.length,
        queuedSubmissions: inspection.submissions.length,
        usage: toJsonValue(usage),
        partial: timeline.currentPartial(),
      };
    },

    listInbox() {
      return root.commit((tx) => listInboxItems(tx, root.id), context);
    },

    async close() {
      await harness.close(context);
    },
  };

  const project: ProjectOperations = {
    workerTimeline(workId) {
      return openWorkerTimeline(harness, root, workId, readPartial);
    },

    listTasks() {
      return root.commit((tx) => listTaskRecords(tx, root.id), context);
    },

    createInboxItem(input, creationOptions) {
      const signal = creationOptions?.signal;
      return admit(async () => {
        signal?.throwIfAborted();
        await configureForInput();
        const creationKey =
          input.creationKey === undefined
            ? undefined
            : `${creationOptions?.source ?? "client"}:${input.creationKey}`;
        return root.commit(
          async (tx) => {
            const record = await createInboxItem(
              tx,
              { kind: "project", root, input, creationKey, relatedId: creationOptions?.relatedId },
              now(),
            );
            // Discard the staged record and notice if cancelled before handing the transaction to Pi.
            signal?.throwIfAborted();
            return record;
          },
          signal === undefined ? context : withAbortSignal(signal, context),
        );
      });
    },

    async publishSurface(input, principal = { kind: "system", id: "txtbx-host" }) {
      const artifact = createSurfaceArtifact(input, {
        id: `surface-${randomUUID()}`,
        principal,
        now: now(),
      });
      await root.commit(async (tx) => {
        const surfaces = await tx.doc(SurfaceArtifactsDoc, root.id);
        surfaces[artifact.id] = artifact;
        await appendTimeline(tx, root.id, { type: "surface", itemId: artifact.id, artifact });
      }, context);
      return artifact;
    },

    async invokeSurfaceCapability(invocation) {
      return invoke(invocation, await readLedgerAndSurfaces());
    },

    async invokeSurfaceTool(surfaceId, toolName, args = {}, { effect, passive } = {}) {
      const state = await readLedgerAndSurfaces();
      const artifact = lookupSurface(state.surfaces, surfaceId);
      if (artifact === undefined) {
        throw new SurfaceToolLookupError("surface", surfaceId);
      }
      const bindings = artifact.capabilities.filter(
        (candidate) =>
          candidate.name === toolName && (effect === undefined || candidate.effect === effect),
      );
      const [binding] = bindings;
      if (binding === undefined || bindings.length !== 1) {
        throw new SurfaceToolLookupError("tool", toolName);
      }
      return invoke(
        {
          id: randomUUID(),
          principal: {
            kind: "surface",
            id: `${artifact.format}:${artifact.id}`,
            surfaceId: artifact.id,
          },
          capability: binding.capability,
          arguments: args,
          surfaceId: artifact.id,
          surfaceBindingName: binding.name,
          surfaceBindingEffect: binding.effect,
          requestedAt: now().toISOString(),
        },
        state,
        { binding, passive: passive === true && binding.effect === "query", coalescePending: true },
      );
    },

    resolveApproval(id, action) {
      // Executors only read durable state, so resolution and its outcome can commit together.
      return root.commit<ApprovalResolution>(async (tx) => {
        const ledger = await tx.doc(LedgerDoc, root.id);
        const pending = Object.hasOwn(ledger.approvals, id) ? ledger.approvals[id] : undefined;
        if (pending === undefined) {
          return { status: "not_found" };
        }
        if (pending.status !== "pending") {
          return { status: "already_resolved" };
        }
        // Detach the approval from the transaction draft before returning it.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const approval = copyJson(pending) as ApprovalRecord;
        const decidedAt = now().toISOString();
        let resolved: ApprovalRecord;
        if (action === "approve") {
          const surfaces = await tx.doc(SurfaceArtifactsDoc, root.id);
          resolved = {
            ...approval,
            status: "approved",
            decidedAt,
            result: executeApprovedInvocation(approval.invocation, ledger, surfaces, policy),
          };
        } else {
          resolved = { ...approval, status: "rejected", decidedAt };
        }
        ledger.approvals[id] = resolved;
        await appendTimeline(tx, root.id, { type: "approval", itemId: id, record: resolved });
        await appendTimeline(
          tx,
          root.id,
          invocationResultItem(
            resolved.invocation,
            resolved.result ?? denied(resolved.invocation, "approval rejected"),
          ),
        );
        return { status: "resolved", approval: resolved };
      }, context);
    },
  };
  const main: Pick<TxtbxMainChatRuntime, "receiveFromProject" | "hasProjectResultNotice"> = {
    async receiveFromProject(projectId, input, signal) {
      signal?.throwIfAborted();
      return root.commit(
        async (tx) => {
          const record = await createInboxItem(tx, { kind: "main", root, projectId, input }, now());
          signal?.throwIfAborted();
          return record;
        },
        signal === undefined ? context : withAbortSignal(signal, context),
      );
    },

    async hasProjectResultNotice(projectId, inboxItemId) {
      const keys = await harness.snapshot(InboxCreationKeysDoc, root.id, context);
      return (
        keys !== undefined && Object.hasOwn(keys, projectResultCreationKey(projectId, inboxItemId))
      );
    },
  };

  return { conversation, project, main };
}

function isBackgroundNotice(kind: string | undefined): boolean {
  return kind === WORK_FINISHED_ENTRY || kind === INBOX_ITEM_CREATED_ENTRY;
}

async function legacyPrompt(tx: Tx, submission: SubmissionRecord): Promise<string | undefined> {
  if (submission.type !== "input") {
    return undefined;
  }
  if (submission.entry !== undefined) {
    const entry = await tx.entry(UserEntry, submission.entry);
    const message = entry?.model?.[0];
    return message?.role === "user" && typeof message.content === "string"
      ? message.content
      : undefined;
  }
  if (submission.status === "queued") {
    const piInbox = await tx.doc(InboxDoc, submission.conversationId);
    const item = piInbox.items.find((candidate) => candidate.id === submission.id);
    if (
      item !== undefined &&
      item.mode !== "write" &&
      item.entry === undefined &&
      typeof item.content === "string"
    ) {
      return item.content;
    }
  }
  // A withdrawn input with no transcript entry cannot be safely attributed.
  return undefined;
}

function canonicalJson(value: JsonValue): string {
  // Use the persisted JSON encoding (e.g. -0 becomes 0), sorting only object members.
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const members = Object.entries(value).map(
    ([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`,
  );
  return `{${members.sort().join(",")}}`;
}

function approvalRequired(approval: ApprovalRecord): CapabilityResult {
  return {
    status: "approval_required",
    invocationId: approval.invocation.id,
    approvalId: approval.id,
    message: approval.reason,
  };
}

function executeApprovedInvocation(
  invocation: CapabilityInvocation,
  ledger: TxtbxLedger,
  surfaces: SurfaceArtifacts,
  policy: CapabilityPolicy,
): CapabilityResult {
  const binding = resolveSurfaceBinding(invocation, surfaces);
  const decision = decideCapability(invocation, {
    policy,
    ...(binding === undefined ? {} : { surfaceBinding: binding }),
  });
  if (decision.kind === "approval_required") {
    return executeSurfaceCapability(invocation, ledger, surfaces);
  }
  return denied(
    invocation,
    decision.kind === "deny" ? decision.reason : "invocation no longer requires approval",
  );
}

function resolveSurfaceBinding(
  invocation: CapabilityInvocation,
  surfaces: SurfaceArtifacts,
): SurfaceCapabilityBinding | undefined {
  if (
    invocation.surfaceId === undefined ||
    (invocation.principal.kind === "surface" &&
      invocation.principal.surfaceId !== invocation.surfaceId)
  ) {
    return undefined;
  }
  const bindings = lookupSurface(surfaces, invocation.surfaceId)?.capabilities.filter(
    (candidate) =>
      candidate.capability === invocation.capability &&
      (invocation.surfaceBindingName === undefined ||
        candidate.name === invocation.surfaceBindingName) &&
      (invocation.surfaceBindingEffect === undefined ||
        candidate.effect === invocation.surfaceBindingEffect),
  );
  // Old records without an effect are safe only when the binding is unambiguous.
  return bindings?.length === 1 ? bindings[0] : undefined;
}

function lookupSurface(surfaces: SurfaceArtifacts, id: string): SurfaceArtifact | undefined {
  return Object.hasOwn(surfaces, id) ? surfaces[id] : undefined;
}

function executeSurfaceCapability(
  invocation: CapabilityInvocation,
  ledger: TxtbxLedger,
  surfaces: SurfaceArtifacts,
): CapabilityResult {
  switch (invocation.capability) {
    case "txtbx.ledger.read":
      return { status: "completed", invocationId: invocation.id, value: copyJson(ledger) };
    case "txtbx.tasks.list":
      return {
        status: "completed",
        invocationId: invocation.id,
        value: copyJson(Object.values(ledger.tasks)),
      };
    case "txtbx.works.list":
      return {
        status: "completed",
        invocationId: invocation.id,
        value: copyJson(Object.values(ledger.works)),
      };
    case "txtbx.surfaces.list":
      return {
        status: "completed",
        invocationId: invocation.id,
        value: copyJson(Object.values(surfaces)),
      };
    default:
      return {
        status: "not_implemented",
        invocationId: invocation.id,
        message: `capability ${invocation.capability} is authorized but has no headless executor yet`,
      };
  }
}

function denied(invocation: CapabilityInvocation, message: string): CapabilityResult {
  return { status: "denied", invocationId: invocation.id, message };
}

export function createMemoryStorage(): Storage {
  return new MemoryStorage();
}
