import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationId,
  Harness as PiHarness,
  Report,
  Storage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  createSurfaceArtifact,
  decideCapability,
  DEFAULT_CAPABILITY_POLICY,
  toJsonValue,
} from "@txtbx/core";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import type {
  ApprovalRecord,
  CapabilityDecision,
  CapabilityInvocation,
  CapabilityPolicy,
  CapabilityResult,
  JsonObject,
  JsonValue,
  ModelRef,
  Principal,
  SurfaceArtifact,
  SurfaceArtifactInput,
  ThinkingLevel,
  TxtbxLedger,
} from "@txtbx/protocol";
import { LedgerDoc } from "./documents.ts";
import {
  createCapabilityGuardExtension,
  createCoordinatorExtension,
  createWorkerExtension,
  DELEGATE_WORKER_TOOL,
  PUBLISH_SURFACE_TOOL,
} from "./extensions.ts";
import { COORDINATOR_INSTRUCTIONS } from "./prompts.ts";
import { assistantEntryText, PiDurableWorkerProvider } from "./worker-provider.ts";

export type TxtbxRuntimeOptions = {
  readonly storage: Storage;
  readonly models: Models;
  readonly cwd: string;
  readonly coordinatorModel: ModelRef;
  readonly workerModel?: ModelRef;
  readonly coordinatorThinkingLevel?: ThinkingLevel;
  readonly workerThinkingLevel?: ThinkingLevel;
  readonly policy?: CapabilityPolicy;
  readonly coordinatorMaxTurns?: number;
  /** Default true. False skips startup configuration and resumption; "on_run" defers them until run. */
  readonly resume?: boolean | "on_run";
  readonly now?: () => Date;
  readonly onReport?: (report: Report) => void;
};

export type TxtbxRunResult = {
  readonly status: "done" | "unanswered";
  readonly answer: string;
  readonly reason?: string;
  readonly ledger: TxtbxLedger;
};

export type TxtbxInspection = {
  readonly rootConversationId: string;
  readonly cwd: string;
  readonly coordinatorModel: ModelRef;
  readonly workerModel: ModelRef;
  readonly ledger: TxtbxLedger;
  readonly liveTasks: number;
  readonly queuedSubmissions: number;
  readonly usage: JsonValue;
};

export type ApprovalAction = "approve" | "reject";

export type ApprovalResolution =
  | { readonly status: "resolved"; readonly approval: ApprovalRecord }
  | { readonly status: "not_found" | "already_resolved" };

export class SurfaceToolLookupError extends Error {
  readonly target: "surface" | "tool";

  constructor(target: "surface" | "tool", name: string) {
    super(`unknown ${target}: ${name}`);
    this.target = target;
  }
}

export interface TxtbxRuntime {
  readonly harness: PiHarness;
  readonly root: Conversation;
  run(prompt: string, options?: { readonly requestId?: string }): Promise<TxtbxRunResult>;
  inspect(): Promise<TxtbxInspection>;
  publishSurface(input: SurfaceArtifactInput, principal?: Principal): Promise<SurfaceArtifact>;
  invokeSurfaceCapability(invocation: CapabilityInvocation): Promise<CapabilityResult>;
  invokeSurfaceTool(
    surfaceId: string,
    toolName: string,
    args?: JsonObject,
  ): Promise<CapabilityResult>;
  resolveApproval(id: string, action: ApprovalAction): Promise<ApprovalResolution>;
  close(): Promise<void>;
}

export async function openTxtbxRuntime(options: TxtbxRuntimeOptions): Promise<TxtbxRuntime> {
  const context = BACKGROUND_CONTEXT;
  const cwd = resolve(options.cwd);
  const policy = options.policy ?? DEFAULT_CAPABILITY_POLICY;
  const workerModel = options.workerModel ?? options.coordinatorModel;
  const now = options.now ?? (() => new Date());

  const workerExtension = createWorkerExtension();
  const guardExtension = createCapabilityGuardExtension({ policy, rootCwd: cwd });
  const workerProvider = new PiDurableWorkerProvider({
    workerExtension,
    guardExtension,
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { thinkingLevel: options.workerThinkingLevel }),
    now,
  });

  const rootState: { rootConversationId?: ConversationId } = {};
  const coordinatorExtension = createCoordinatorExtension({
    rootConversationId: () => {
      if (rootState.rootConversationId === undefined) {
        throw new Error("txtbx root is not open yet");
      }
      return rootState.rootConversationId;
    },
    cwd,
    workerModel,
    policy,
    workerProvider,
    now,
  });

  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(workerExtension);
  registry.install(guardExtension);
  registry.install(coordinatorExtension);

  const harness = await Harness.open(
    options.storage,
    {
      models: options.models,
      registry,
      settings: {
        extensions: [coordinatorExtension],
        toolExecution: "parallel",
        afterFailedRun: "keep",
      },
      env: ({ cwd: conversationCwd }) => new NodeExecutionEnv({ cwd: conversationCwd ?? cwd }),
      ...(options.onReport === undefined ? {} : { onReport: options.onReport }),
    },
    context,
  );

  const coordinatorTools = (coordinatorExtension.tools ?? []).filter(
    (tool) => tool.name === DELEGATE_WORKER_TOOL || tool.name === PUBLISH_SURFACE_TOOL,
  );
  const rootAgent = {
    model: options.coordinatorModel,
    ...(options.coordinatorThinkingLevel === undefined
      ? {}
      : { thinkingLevel: options.coordinatorThinkingLevel }),
    extensions: [coordinatorExtension],
    tools: coordinatorTools,
    instructions: COORDINATOR_INSTRUCTIONS,
    cwd,
    maxTurns: options.coordinatorMaxTurns ?? 32,
  };

  const root = await harness.root(context, { agent: rootAgent });
  rootState.rootConversationId = root.id;
  if (options.resume === undefined || options.resume === true) {
    await root.configure(rootAgent, context);
    harness.resume();
  }
  let deferredConfiguration: Promise<void> | undefined;

  async function readLedger(): Promise<TxtbxLedger> {
    return (await harness.snapshot(LedgerDoc, root.id, context)) ?? structuredClone(EMPTY_LEDGER);
  }

  async function invoke(
    invocation: CapabilityInvocation,
    ledger: TxtbxLedger,
  ): Promise<CapabilityResult> {
    const decision = decideSurfaceInvocation(invocation, ledger, policy);
    if (decision.kind === "deny") {
      return denied(invocation, decision.reason);
    }
    if (decision.kind === "allow") {
      return executeSurfaceCapability(invocation, ledger);
    }

    const approval: ApprovalRecord = {
      id: `approval-${invocation.id}`,
      invocation,
      status: "pending",
      reason: decision.reason,
      createdAt: now().toISOString(),
    };
    await root.commit(async (tx) => {
      const draft = await tx.doc(LedgerDoc, root.id);
      draft.approvals[approval.id] = approval;
    }, context);
    return {
      status: "approval_required",
      invocationId: invocation.id,
      message: decision.reason,
      approvalId: approval.id,
    };
  }

  return {
    harness,
    root,

    async run(prompt, runOptions = {}) {
      if (options.resume === "on_run") {
        await (deferredConfiguration ??= root.configure(rootAgent, context));
      }
      const submission = await root.submit(
        {
          type: "input",
          content: prompt,
          ...(runOptions.requestId === undefined ? {} : { requestId: runOptions.requestId }),
        },
        context,
      );
      const settled = await submission.wait(context);
      const ledger = await readLedger();
      if (settled.status === "done" && settled.type === "input") {
        const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
        return { status: "done", answer: assistantEntryText(answer), ledger };
      }
      return {
        status: "unanswered",
        answer: "",
        reason:
          settled.status === "unanswered" && "reason" in settled
            ? String(settled.reason)
            : settled.status,
        ledger,
      };
    },

    async inspect() {
      const [ledger, inspection, usage, rootAgent] = await Promise.all([
        readLedger(),
        harness.inspect(context),
        harness.usage(context),
        root.agent(context),
      ]);
      return {
        rootConversationId: String(root.id),
        cwd,
        coordinatorModel: rootAgent.model ?? options.coordinatorModel,
        workerModel,
        ledger,
        liveTasks: inspection.tasks.length,
        queuedSubmissions: inspection.submissions.length,
        usage: toJsonValue(usage),
      };
    },

    async publishSurface(input, principal = { kind: "system", id: "txtbx-host" }) {
      const artifact = createSurfaceArtifact(input, {
        id: `surface-${randomUUID()}`,
        principal,
        now: now(),
      });
      await root.commit(async (tx) => {
        const ledger = (await tx.doc(LedgerDoc, root.id)) as {
          surfaces: Record<string, SurfaceArtifact>;
        };
        ledger.surfaces = { ...ledger.surfaces, [artifact.id]: artifact };
      }, context);
      return artifact;
    },

    async invokeSurfaceCapability(invocation) {
      return invoke(invocation, await readLedger());
    },

    async invokeSurfaceTool(surfaceId, toolName, args = {}) {
      const ledger = await readLedger();
      const artifact = lookupSurface(ledger, surfaceId);
      if (artifact === undefined) {
        throw new SurfaceToolLookupError("surface", surfaceId);
      }
      const binding = artifact.capabilities.find((candidate) => candidate.name === toolName);
      if (binding === undefined) {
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
          requestedAt: now().toISOString(),
        },
        ledger,
      );
    },

    resolveApproval(id, action) {
      // The current executors only read the ledger, so resolution and its outcome can commit together.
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
        const resolved: ApprovalRecord = {
          ...approval,
          status: action === "approve" ? "approved" : "rejected",
          decidedAt: now().toISOString(),
          ...(action === "approve"
            ? { result: executeApprovedInvocation(approval.invocation, ledger, policy) }
            : {}),
        };
        ledger.approvals[id] = resolved;
        return { status: "resolved", approval: resolved };
      }, context);
    },

    async close() {
      await harness.close(context);
    },
  };
}

function executeApprovedInvocation(
  invocation: CapabilityInvocation,
  ledger: TxtbxLedger,
  policy: CapabilityPolicy,
): CapabilityResult {
  const decision = decideSurfaceInvocation(invocation, ledger, policy);
  if (decision.kind === "approval_required") {
    return executeSurfaceCapability(invocation, ledger);
  }
  return denied(
    invocation,
    decision.kind === "deny" ? decision.reason : "invocation no longer requires approval",
  );
}

function decideSurfaceInvocation(
  invocation: CapabilityInvocation,
  ledger: TxtbxLedger,
  policy: CapabilityPolicy,
): CapabilityDecision {
  const artifact =
    invocation.surfaceId === undefined ? undefined : lookupSurface(ledger, invocation.surfaceId);
  const principalMatches =
    invocation.principal.kind !== "surface" ||
    invocation.principal.surfaceId === invocation.surfaceId;
  const binding = principalMatches
    ? artifact?.capabilities.find(
        (candidate) =>
          candidate.capability === invocation.capability &&
          (invocation.surfaceBindingName === undefined ||
            candidate.name === invocation.surfaceBindingName),
      )
    : undefined;
  return decideCapability(invocation, {
    policy,
    ...(binding === undefined ? {} : { surfaceBinding: binding }),
  });
}

function lookupSurface(ledger: TxtbxLedger, id: string): SurfaceArtifact | undefined {
  return Object.hasOwn(ledger.surfaces, id) ? ledger.surfaces[id] : undefined;
}

function executeSurfaceCapability(
  invocation: CapabilityInvocation,
  ledger: TxtbxLedger,
): CapabilityResult {
  switch (invocation.capability) {
    case "txtbx.ledger.read":
      return { status: "completed", invocationId: invocation.id, value: copyJson(ledger) };
    case "txtbx.assignments.list":
      return {
        status: "completed",
        invocationId: invocation.id,
        value: copyJson(Object.values(ledger.assignments)),
      };
    case "txtbx.surfaces.list":
      return {
        status: "completed",
        invocationId: invocation.id,
        value: copyJson(Object.values(ledger.surfaces)),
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
