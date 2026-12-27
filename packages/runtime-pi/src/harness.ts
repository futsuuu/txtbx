import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
  CapabilityInvocation,
  CapabilityPolicy,
  CapabilityResult,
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
  /** Default true. False opens without resuming or reconfiguring the root. */
  readonly resume?: boolean;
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

export interface TxtbxRuntime {
  readonly harness: PiHarness;
  readonly root: Conversation;
  run(prompt: string, options?: { readonly requestId?: string }): Promise<TxtbxRunResult>;
  inspect(): Promise<TxtbxInspection>;
  publishSurface(input: SurfaceArtifactInput, principal?: Principal): Promise<SurfaceArtifact>;
  invokeSurfaceCapability(invocation: CapabilityInvocation): Promise<CapabilityResult>;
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
  if (options.resume !== false) {
    await root.configure(rootAgent, context);
    harness.resume();
  }

  async function readLedger(): Promise<TxtbxLedger> {
    return (await harness.snapshot(LedgerDoc, root.id, context)) ?? structuredClone(EMPTY_LEDGER);
  }

  return {
    harness,
    root,

    async run(prompt, runOptions = {}) {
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
      const ledger = await readLedger();
      const artifact =
        invocation.surfaceId === undefined ? undefined : ledger.surfaces[invocation.surfaceId];
      const principalMatches =
        invocation.principal.kind !== "surface" ||
        invocation.principal.surfaceId === invocation.surfaceId;
      const binding = principalMatches
        ? artifact?.capabilities.find((candidate) =>
            invocation.surfaceBindingName === undefined
              ? candidate.capability === invocation.capability
              : candidate.name === invocation.surfaceBindingName &&
                candidate.capability === invocation.capability,
          )
        : undefined;
      const decision = decideCapability(invocation, {
        policy,
        ...(binding === undefined ? {} : { surfaceBinding: binding }),
      });

      if (decision.kind === "deny") {
        return { status: "denied", invocationId: invocation.id, message: decision.reason };
      }
      if (decision.kind === "approval_required") {
        const approval: ApprovalRecord = {
          id: `approval-${invocation.id}`,
          invocation,
          status: "pending",
          reason: decision.reason,
          createdAt: now().toISOString(),
        };
        await root.commit(async (tx) => {
          const draft = (await tx.doc(LedgerDoc, root.id)) as {
            approvals: Record<string, ApprovalRecord>;
          };
          draft.approvals = { ...draft.approvals, [approval.id]: approval };
        }, context);
        return {
          status: "approval_required",
          invocationId: invocation.id,
          message: decision.reason,
          approvalId: approval.id,
        };
      }

      switch (invocation.capability) {
        case "txtbx.ledger.read":
          return {
            status: "completed",
            invocationId: invocation.id,
            value: toJsonValue(ledger),
          };
        case "txtbx.assignments.list":
          return {
            status: "completed",
            invocationId: invocation.id,
            value: toJsonValue(Object.values(ledger.assignments)),
          };
        case "txtbx.surfaces.list":
          return {
            status: "completed",
            invocationId: invocation.id,
            value: toJsonValue(Object.values(ledger.surfaces)),
          };
        default:
          return {
            status: "not_implemented",
            invocationId: invocation.id,
            message: `capability ${invocation.capability} is authorized but has no headless executor yet`,
          };
      }
    },

    async close() {
      await harness.close(context);
    },
  };
}

export function createMemoryStorage(): Storage {
  return new MemoryStorage();
}
