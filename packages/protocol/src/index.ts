export type JsonValue =
  | null
  | boolean
  | number
  | string
  | Array<JsonValue>
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export type ModelRef = {
  readonly provider: string;
  readonly modelId: string;
};

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const TOOL_CAPABILITIES = ["read", "write", "edit", "bash"] as const;
export type ToolCapability = (typeof TOOL_CAPABILITIES)[number];

export type Principal =
  | { readonly kind: "coordinator"; readonly id: string }
  | { readonly kind: "worker"; readonly id: string; readonly assignmentId: string }
  | { readonly kind: "surface"; readonly id: string; readonly surfaceId: string }
  | { readonly kind: "system"; readonly id: string };

export type WorkerAssignmentInput = {
  readonly objective: string;
  readonly context?: string;
  readonly acceptanceCriteria?: Array<string>;
  readonly capabilities?: Array<ToolCapability>;
  readonly cwd?: string;
  readonly maxTurns?: number;
};

export type WorkerAssignment = {
  readonly id: string;
  readonly objective: string;
  readonly context: string;
  readonly acceptanceCriteria: Array<string>;
  readonly capabilities: Array<ToolCapability>;
  readonly cwd: string;
  readonly maxTurns: number;
  readonly model: ModelRef;
  readonly createdAt: string;
};

export type WorkerReportStatus = "completed" | "blocked" | "failed";

export type WorkerEvidence = {
  readonly kind: "file" | "command" | "test" | "observation" | "other";
  readonly summary: string;
  readonly reference?: string;
};

export type ArtifactReference = {
  readonly kind: string;
  readonly id: string;
  readonly title?: string;
  readonly uri?: string;
};

export type WorkerReport = {
  readonly status: WorkerReportStatus;
  readonly summary: string;
  readonly evidence: Array<WorkerEvidence>;
  readonly artifacts: Array<ArtifactReference>;
  readonly uncertainties: Array<string>;
};

export type AssignmentStatus = "queued" | "running" | "completed" | "blocked" | "failed";

export type AssignmentRecord = {
  readonly assignment: WorkerAssignment;
  readonly status: AssignmentStatus;
  readonly parentConversationId: string;
  readonly workerConversationId?: string;
  readonly report?: WorkerReport;
  readonly error?: string;
  readonly updatedAt: string;
};

export type SurfaceEffect = "query" | "mutation";
export type SurfaceApproval = "never" | "required";

export type SurfaceCapabilityBinding = {
  /** Name exposed inside the surface program, for example an OpenUI Query tool name. */
  readonly name: string;
  /** Stable txtbx capability that the host gateway actually authorizes and executes. */
  readonly capability: string;
  readonly effect: SurfaceEffect;
  readonly approval: SurfaceApproval;
};

export type SurfaceArtifactInput = {
  readonly format: string;
  readonly version: string;
  readonly title?: string;
  readonly payload: JsonValue;
  readonly capabilities?: Array<SurfaceCapabilityBinding>;
};

export type SurfaceArtifact = {
  readonly id: string;
  readonly format: string;
  readonly version: string;
  readonly title?: string;
  readonly payload: JsonValue;
  readonly capabilities: Array<SurfaceCapabilityBinding>;
  readonly createdBy: Principal;
  readonly createdAt: string;
  readonly revision: number;
};

export type CapabilityInvocation = {
  readonly id: string;
  readonly principal: Principal;
  readonly capability: string;
  readonly arguments: JsonObject;
  readonly surfaceId?: string;
  /** Exact surface binding requested; authorization must not substitute
   * another binding that happens to name the same capability. */
  readonly surfaceBindingName?: string;
  readonly requestedAt: string;
};

export type CapabilityDecision =
  | { readonly kind: "allow"; readonly reason: string }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "approval_required"; readonly reason: string };

export type CapabilityResult =
  | {
      readonly status: "completed";
      readonly invocationId: string;
      readonly value: JsonValue;
    }
  | {
      readonly status: "denied" | "approval_required" | "not_implemented" | "failed";
      readonly invocationId: string;
      readonly message: string;
      readonly approvalId?: string;
    };

export type ApprovalRecord = {
  readonly id: string;
  readonly invocation: CapabilityInvocation;
  readonly status: "pending" | "approved" | "rejected" | "expired";
  readonly reason: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly result?: CapabilityResult;
};

export type CapabilityPolicy = {
  readonly allowedWorkerCapabilities: Array<ToolCapability>;
  readonly defaultWorkerCapabilities: Array<ToolCapability>;
  readonly surfaceQueryCapabilities: Array<string>;
  readonly surfaceMutationCapabilities: Array<string>;
  readonly requireApprovalForSurfaceMutations: boolean;
};

export type TxtbxLedger = {
  readonly version: 1;
  readonly assignments: { [id: string]: AssignmentRecord };
  readonly surfaces: { [id: string]: SurfaceArtifact };
  readonly approvals: { [id: string]: ApprovalRecord };
};

export type TimelineCursor = {
  readonly logId: string;
  readonly seq: number;
};

/** Each event replaces the previous version of its item, if any. */
export type TimelineItem = { readonly itemId: string } & (
  | { readonly type: "user.prompt" | "coordinator.message"; readonly text: string }
  | { readonly type: "run.aborted" }
  | { readonly type: "assignment"; readonly record: AssignmentRecord }
  | { readonly type: "surface"; readonly artifact: SurfaceArtifact }
  | { readonly type: "approval"; readonly record: ApprovalRecord }
  | {
      readonly type: "invocation.result";
      readonly capability: string;
      readonly result:
        | Omit<Extract<CapabilityResult, { status: "completed" }>, "value">
        | Exclude<CapabilityResult, { status: "completed" }>;
    }
);

export type WorkerTimelineItem = { readonly itemId: string } & (
  | { readonly type: "worker.prompt"; readonly text: string }
  | {
      readonly type: "worker.message";
      readonly text: string;
      readonly outcome: "completed" | "aborted" | "error";
      readonly toolCalls: ReadonlyArray<{
        readonly callId: string;
        readonly name: string;
        readonly arguments: JsonObject;
      }>;
    }
  | {
      readonly type: "worker.tool.result";
      readonly callId: string;
      readonly name: string;
      readonly text: string;
      readonly isError: boolean;
    }
);

export type TimelineEvent<Item = TimelineItem> = {
  readonly cursor: TimelineCursor;
  readonly item: Item;
};

export type TimelinePage<Item = TimelineItem> = {
  readonly events: ReadonlyArray<TimelineEvent<Item>>;
  readonly hasMore: boolean;
  readonly nextBefore: TimelineCursor | null;
};

export type PartialText = {
  readonly itemId: string;
  readonly text: string;
};

export type TextDelta = {
  readonly itemId: string;
  /** Replace text from this UTF-16 offset onward. */
  readonly offset: number;
  readonly delta: string;
};

export type StreamSnapshot<Item> = {
  readonly timeline: TimelinePage<Item>;
  readonly cursor: TimelineCursor;
  readonly reset: boolean;
  readonly partial: PartialText | null;
};

export type TimelineSnapshot = StreamSnapshot<TimelineItem> & { readonly ledger: TxtbxLedger };
export type WorkerTimelineSnapshot = StreamSnapshot<WorkerTimelineItem> & {
  readonly assignmentId: string;
};

export const EMPTY_LEDGER: TxtbxLedger = {
  version: 1,
  assignments: {},
  surfaces: {},
  approvals: {},
};

/**
 * Worker execution is a seam, not a synonym for a Pi child conversation.
 * A provider may run the assignment in-process, in another process, through
 * ACP, or on another device. The host context is deliberately provider-owned:
 * Pi needs its tool invocation API to own the child conversation, while a
 * remote provider would need a transport handle instead.
 */
export interface WorkerPort<HostContext = unknown> {
  readonly name: string;
  readonly capabilities: Array<string>;
  delegate(assignment: WorkerAssignment, host: HostContext): Promise<WorkerReport>;
}

/**
 * A surface is a versioned artifact plus capability bindings. Renderers such
 * as OpenUI live outside the core; they publish artifacts and send capability
 * invocations back through this port.
 */
export interface SurfacePort {
  publish(input: SurfaceArtifactInput, principal: Principal): Promise<SurfaceArtifact>;
  invoke(invocation: CapabilityInvocation): Promise<CapabilityResult>;
}

export interface CapabilityPort {
  invoke(invocation: CapabilityInvocation): Promise<CapabilityResult>;
}

export type TxtbxEvent =
  | { readonly type: "assignment.started"; readonly assignmentId: string }
  | {
      readonly type: "assignment.finished";
      readonly assignmentId: string;
      readonly status: AssignmentStatus;
    }
  | { readonly type: "surface.published"; readonly surfaceId: string; readonly format: string }
  | {
      readonly type: "capability.decided";
      readonly invocationId: string;
      readonly decision: CapabilityDecision["kind"];
    };
