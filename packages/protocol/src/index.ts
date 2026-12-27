// oxlint-disable-next-line import/no-namespace -- keep Valibot's schema DSL qualified.
import * as v from "valibot";

export { parse as parseWire, safeParse as safeParseWire } from "valibot";

export type JsonValue = null | boolean | number | string | Array<JsonValue> | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

// JSON keys are data, including keys such as "constructor" and "__proto__".
// Validate both container kinds with the same nonrecursive walker.
export const JsonObjectSchema = v.custom<JsonObject>(
  (input) => isPlainObject(input) && hasJsonContents(input),
  "Expected a JSON object",
);
export const JsonValueSchema = v.custom<JsonValue>(
  (input) =>
    Array.isArray(input) || isPlainObject(input) ? hasJsonContents(input) : isJsonScalar(input),
  "Expected a JSON value",
);

function isPlainObject(input: unknown): input is object {
  if (typeof input !== "object" || input === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

function isJsonScalar(input: unknown): boolean {
  return (
    input === null ||
    typeof input === "boolean" ||
    typeof input === "string" ||
    (typeof input === "number" && Number.isFinite(input))
  );
}

// Request bodies are size-limited, not depth-limited. Track just the containers
// on the current path, so shared subtrees are valid but cycles are not.
function hasJsonContents(root: object): boolean {
  const stack: Array<{ container: object; values: ReadonlyArray<unknown>; index: number }> = [];
  const active = new Set<object>();
  function push(container: object) {
    const values: ReadonlyArray<unknown> = Array.isArray(container)
      ? container
      : Object.values(container);
    stack.push({ container, values, index: 0 });
    active.add(container);
  }

  push(root);
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    if (frame.index === frame.values.length) {
      active.delete(frame.container);
      stack.pop();
      continue;
    }
    const value = frame.values[frame.index++];
    if (Array.isArray(value) || isPlainObject(value)) {
      if (active.has(value)) {
        return false;
      }
      push(value);
    } else if (!isJsonScalar(value)) {
      return false;
    }
  }
  return true;
}

// Named envelopes ignore unknown fields; readonly affects types, not runtime objects.
function readonlyObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  return v.pipe(v.object(entries), v.readonly());
}

const nonnegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

export const ModelRefSchema = readonlyObject({ provider: v.string(), modelId: v.string() });
export type ModelRef = v.InferOutput<typeof ModelRefSchema>;

export const TOOL_CAPABILITIES = ["read", "write", "edit", "bash"] as const;
export const ToolCapabilitySchema = v.picklist(TOOL_CAPABILITIES);
export type ToolCapability = v.InferOutput<typeof ToolCapabilitySchema>;

export const PrincipalSchema = v.pipe(
  v.variant("kind", [
    v.object({ kind: v.literal("coordinator"), id: v.string() }),
    v.object({ kind: v.literal("worker"), id: v.string(), assignmentId: v.string() }),
    v.object({ kind: v.literal("surface"), id: v.string(), surfaceId: v.string() }),
    v.object({ kind: v.literal("system"), id: v.string() }),
  ]),
  v.readonly(),
);
export type Principal = v.InferOutput<typeof PrincipalSchema>;

export const WorkerAssignmentSchema = readonlyObject({
  id: v.string(),
  objective: v.string(),
  context: v.string(),
  acceptanceCriteria: v.array(v.string()),
  capabilities: v.array(ToolCapabilitySchema),
  cwd: v.string(),
  maxTurns: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200)),
  model: ModelRefSchema,
  createdAt: v.string(),
});
export type WorkerAssignment = v.InferOutput<typeof WorkerAssignmentSchema>;

export const WorkerReportStatusSchema = v.picklist(["completed", "blocked", "failed"]);
export type WorkerReportStatus = v.InferOutput<typeof WorkerReportStatusSchema>;

export const WorkerEvidenceSchema = readonlyObject({
  kind: v.picklist(["file", "command", "test", "observation", "other"]),
  summary: v.string(),
  reference: v.optional(v.string()),
});
export type WorkerEvidence = v.InferOutput<typeof WorkerEvidenceSchema>;

export const ArtifactReferenceSchema = readonlyObject({
  kind: v.string(),
  id: v.string(),
  title: v.optional(v.string()),
  uri: v.optional(v.string()),
});
export type ArtifactReference = v.InferOutput<typeof ArtifactReferenceSchema>;

export const WorkerReportSchema = readonlyObject({
  status: WorkerReportStatusSchema,
  summary: v.string(),
  evidence: v.array(WorkerEvidenceSchema),
  artifacts: v.array(ArtifactReferenceSchema),
  uncertainties: v.array(v.string()),
});
export type WorkerReport = v.InferOutput<typeof WorkerReportSchema>;

export const AssignmentStatusSchema = v.picklist([
  "queued",
  "running",
  "completed",
  "blocked",
  "failed",
]);
export type AssignmentStatus = v.InferOutput<typeof AssignmentStatusSchema>;

export const AssignmentRecordSchema = readonlyObject({
  assignment: WorkerAssignmentSchema,
  status: AssignmentStatusSchema,
  parentConversationId: v.string(),
  workerConversationId: v.optional(v.string()),
  report: v.optional(WorkerReportSchema),
  error: v.optional(v.string()),
  updatedAt: v.string(),
});
export type AssignmentRecord = v.InferOutput<typeof AssignmentRecordSchema>;

export const SurfaceEffectSchema = v.picklist(["query", "mutation"]);
export type SurfaceEffect = v.InferOutput<typeof SurfaceEffectSchema>;
export const SurfaceApprovalSchema = v.picklist(["never", "required"]);
export type SurfaceApproval = v.InferOutput<typeof SurfaceApprovalSchema>;

export const SurfaceCapabilityBindingSchema = readonlyObject({
  // Name exposed inside the surface program, for example an OpenUI Query tool name.
  name: v.string(),
  // Stable txtbx capability that the host gateway actually authorizes and executes.
  capability: v.string(),
  effect: SurfaceEffectSchema,
  approval: SurfaceApprovalSchema,
});
export type SurfaceCapabilityBinding = v.InferOutput<typeof SurfaceCapabilityBindingSchema>;

export const SurfaceArtifactSchema = readonlyObject({
  id: v.string(),
  format: v.string(),
  version: v.string(),
  title: v.optional(v.string()),
  payload: JsonValueSchema,
  capabilities: v.array(SurfaceCapabilityBindingSchema),
  createdBy: PrincipalSchema,
  createdAt: v.string(),
  revision: nonnegativeInteger,
});
export type SurfaceArtifact = v.InferOutput<typeof SurfaceArtifactSchema>;

export const CapabilityInvocationSchema = readonlyObject({
  id: v.string(),
  principal: PrincipalSchema,
  capability: v.string(),
  arguments: JsonObjectSchema,
  surfaceId: v.optional(v.string()),
  // Authorization must not substitute another binding that names the same capability.
  surfaceBindingName: v.optional(v.string()),
  requestedAt: v.string(),
});
export type CapabilityInvocation = v.InferOutput<typeof CapabilityInvocationSchema>;

const completedResultEntries = { status: v.literal("completed"), invocationId: v.string() };
const uncompletedResult = v.object({
  status: v.picklist(["denied", "approval_required", "not_implemented", "failed"]),
  invocationId: v.string(),
  message: v.string(),
  approvalId: v.optional(v.string()),
});
export const CapabilityResultSchema = v.pipe(
  v.variant("status", [
    v.object({ ...completedResultEntries, value: JsonValueSchema }),
    uncompletedResult,
  ]),
  v.readonly(),
);
export type CapabilityResult = v.InferOutput<typeof CapabilityResultSchema>;

export const ApprovalRecordSchema = readonlyObject({
  id: v.string(),
  invocation: CapabilityInvocationSchema,
  status: v.picklist(["pending", "approved", "rejected", "expired"]),
  reason: v.string(),
  createdAt: v.string(),
  decidedAt: v.optional(v.string()),
  result: v.optional(CapabilityResultSchema),
});
export type ApprovalRecord = v.InferOutput<typeof ApprovalRecordSchema>;

function ledgerRecords<RecordSchema extends v.GenericSchema>(record: RecordSchema) {
  // Valibot records accept arrays and silently skip these IDs. Reject both before parsing entries.
  return v.pipe(
    v.custom<object>(isPlainObject, "Expected an ID-keyed object"),
    v.check(
      (input) =>
        !["constructor", "prototype", "__proto__"].some((key) => Object.hasOwn(input, key)),
      "Ledger IDs cannot be constructor, prototype, or __proto__",
    ),
    v.record(v.string(), record),
    // Valibot infers a readonly index when entries are readonly; the ledger updates entries in place.
    v.transform((entries): Record<string, v.InferOutput<RecordSchema>> => entries),
  );
}

export const TxtbxLedgerSchema = readonlyObject({
  version: v.literal(1),
  assignments: ledgerRecords(AssignmentRecordSchema),
  surfaces: ledgerRecords(SurfaceArtifactSchema),
  approvals: ledgerRecords(ApprovalRecordSchema),
});
export type TxtbxLedger = v.InferOutput<typeof TxtbxLedgerSchema>;

export const EMPTY_LEDGER: TxtbxLedger = {
  version: 1,
  assignments: {},
  surfaces: {},
  approvals: {},
};

export const TimelineCursorSchema = readonlyObject({ logId: v.string(), seq: nonnegativeInteger });
export type TimelineCursor = v.InferOutput<typeof TimelineCursorSchema>;

const itemId = { itemId: v.string() };

/** Each event replaces the previous version of its item, if any. */
export const TimelineItemSchema = v.pipe(
  v.variant("type", [
    v.object({
      ...itemId,
      type: v.picklist(["user.prompt", "coordinator.message"]),
      text: v.string(),
    }),
    v.object({ ...itemId, type: v.literal("run.aborted") }),
    v.object({ ...itemId, type: v.literal("assignment"), record: AssignmentRecordSchema }),
    v.object({ ...itemId, type: v.literal("surface"), artifact: SurfaceArtifactSchema }),
    v.object({ ...itemId, type: v.literal("approval"), record: ApprovalRecordSchema }),
    v.object({
      ...itemId,
      type: v.literal("invocation.result"),
      capability: v.string(),
      // Timeline outcomes omit completed query values, which can include the entire ledger.
      result: v.pipe(
        v.variant("status", [v.object(completedResultEntries), uncompletedResult]),
        v.readonly(),
      ),
    }),
  ]),
  v.readonly(),
);
export type TimelineItem = v.InferOutput<typeof TimelineItemSchema>;

export const WorkerToolCallSchema = readonlyObject({
  callId: v.string(),
  name: v.string(),
  arguments: JsonObjectSchema,
});
export type WorkerToolCall = v.InferOutput<typeof WorkerToolCallSchema>;

export const WorkerTimelineItemSchema = v.pipe(
  v.variant("type", [
    v.object({ ...itemId, type: v.literal("worker.prompt"), text: v.string() }),
    v.object({
      ...itemId,
      type: v.literal("worker.message"),
      text: v.string(),
      outcome: v.picklist(["completed", "aborted", "error"]),
      toolCalls: v.pipe(v.array(WorkerToolCallSchema), v.readonly()),
    }),
    v.object({
      ...itemId,
      type: v.literal("worker.tool.result"),
      callId: v.string(),
      name: v.string(),
      text: v.string(),
      isError: v.boolean(),
    }),
  ]),
  v.readonly(),
);
export type WorkerTimelineItem = v.InferOutput<typeof WorkerTimelineItemSchema>;

const eventEntries = { cursor: TimelineCursorSchema };
export const TimelineEventSchema = readonlyObject({ ...eventEntries, item: TimelineItemSchema });
export type TimelineEvent = v.InferOutput<typeof TimelineEventSchema>;
export const WorkerTimelineEventSchema = readonlyObject({
  ...eventEntries,
  item: WorkerTimelineItemSchema,
});
export type WorkerTimelineEvent = v.InferOutput<typeof WorkerTimelineEventSchema>;

const pageEntries = { hasMore: v.boolean(), nextBefore: v.nullable(TimelineCursorSchema) };
export const TimelinePageSchema = readonlyObject({
  ...pageEntries,
  events: v.pipe(v.array(TimelineEventSchema), v.readonly()),
});
export type TimelinePage = v.InferOutput<typeof TimelinePageSchema>;
export const WorkerTimelinePageSchema = readonlyObject({
  ...pageEntries,
  events: v.pipe(v.array(WorkerTimelineEventSchema), v.readonly()),
});
export type WorkerTimelinePage = v.InferOutput<typeof WorkerTimelinePageSchema>;

export const PartialTextSchema = readonlyObject({ ...itemId, text: v.string() });
export type PartialText = v.InferOutput<typeof PartialTextSchema>;

export const TextDeltaSchema = readonlyObject({
  ...itemId,
  // Replace text from this UTF-16 offset onward.
  offset: nonnegativeInteger,
  delta: v.string(),
});
export type TextDelta = v.InferOutput<typeof TextDeltaSchema>;

export const TextClearSchema = readonlyObject(itemId);
export type TextClear = v.InferOutput<typeof TextClearSchema>;

const streamSnapshotEntries = {
  cursor: TimelineCursorSchema,
  reset: v.boolean(),
  partial: v.nullable(PartialTextSchema),
};

export const TimelineSnapshotSchema = readonlyObject({
  ...streamSnapshotEntries,
  timeline: TimelinePageSchema,
  ledger: TxtbxLedgerSchema,
});
export type TimelineSnapshot = v.InferOutput<typeof TimelineSnapshotSchema>;

export const WorkerTimelineSnapshotSchema = readonlyObject({
  ...streamSnapshotEntries,
  timeline: WorkerTimelinePageSchema,
  assignmentId: v.string(),
});
export type WorkerTimelineSnapshot = v.InferOutput<typeof WorkerTimelineSnapshotSchema>;

// Validate nonblank strings without normalizing the original text or IDs.
const nonblank = v.pipe(
  v.string(),
  v.check((value) => value.trim().length > 0, "Expected nonblank text"),
);

export const RunRequestSchema = readonlyObject({
  prompt: nonblank,
  requestId: v.optional(v.string()),
});
export type RunRequest = v.InferOutput<typeof RunRequestSchema>;

export const InvokeRequestSchema = readonlyObject({
  surfaceId: nonblank,
  tool: nonblank,
  args: v.optional(JsonObjectSchema),
});
export type InvokeRequest = v.InferOutput<typeof InvokeRequestSchema>;

export const TxtbxRunResultSchema = readonlyObject({
  status: v.picklist(["done", "unanswered"]),
  answer: v.string(),
  reason: v.optional(v.string()),
  ledger: TxtbxLedgerSchema,
});
export type TxtbxRunResult = v.InferOutput<typeof TxtbxRunResultSchema>;

export const TxtbxAbortResultSchema = readonlyObject({ status: v.picklist(["aborted", "idle"]) });
export type TxtbxAbortResult = v.InferOutput<typeof TxtbxAbortResultSchema>;

/** The inspection response from GET /snapshot (not the SSE snapshot). */
export const TxtbxInspectionSchema = readonlyObject({
  rootConversationId: v.string(),
  cwd: v.string(),
  coordinatorModel: ModelRefSchema,
  workerModel: ModelRefSchema,
  ledger: TxtbxLedgerSchema,
  liveTasks: nonnegativeInteger,
  queuedSubmissions: nonnegativeInteger,
  usage: JsonValueSchema,
  partial: v.nullable(PartialTextSchema),
});
export type TxtbxInspection = v.InferOutput<typeof TxtbxInspectionSchema>;

export const HealthResponseSchema = readonlyObject({ ok: v.literal(true) });
export type HealthResponse = v.InferOutput<typeof HealthResponseSchema>;

export const ErrorResponseSchema = readonlyObject({ error: v.string() });
export type ErrorResponse = v.InferOutput<typeof ErrorResponseSchema>;

// Internal contracts. These are not serialized by the daemon.
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type WorkerAssignmentInput = {
  readonly objective: string;
  readonly context?: string;
  readonly acceptanceCriteria?: Array<string>;
  readonly capabilities?: Array<ToolCapability>;
  readonly cwd?: string;
  readonly maxTurns?: number;
};

export type SurfaceArtifactInput = {
  readonly format: string;
  readonly version: string;
  readonly title?: string;
  readonly payload: JsonValue;
  readonly capabilities?: Array<SurfaceCapabilityBinding>;
};

export type CapabilityDecision =
  | { readonly kind: "allow"; readonly reason: string }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "approval_required"; readonly reason: string };

export type CapabilityPolicy = {
  readonly allowedWorkerCapabilities: Array<ToolCapability>;
  readonly defaultWorkerCapabilities: Array<ToolCapability>;
  readonly surfaceQueryCapabilities: Array<string>;
  readonly surfaceMutationCapabilities: Array<string>;
  readonly requireApprovalForSurfaceMutations: boolean;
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
