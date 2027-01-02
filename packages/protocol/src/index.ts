import { z } from "zod/v4";

export { parse as parseWire, safeParse as safeParseWire } from "zod/v4";

export type JsonValue = null | boolean | number | string | Array<JsonValue> | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

// JSON keys are data, including keys such as "constructor" and "__proto__".
// Validate both container kinds with the same nonrecursive walker.
export const JsonObjectSchema = z.custom<JsonObject>(
  (input) => isPlainObject(input) && hasJsonContents(input),
  "Expected a JSON object",
);
export const JsonValueSchema = z.custom<JsonValue>(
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
function readonlyOutput<Schema extends z.ZodType>(schema: Schema) {
  return schema.transform((value): Readonly<z.output<Schema>> => value);
}

function readonlyObject<const Shape extends z.ZodRawShape>(shape: Shape) {
  return readonlyOutput(z.object(shape));
}

const nonnegativeInteger = z.int().nonnegative();
// Validate nonblank strings without normalizing the original text or IDs.
const nonblank = z.string().refine((value) => value.trim().length > 0, "Expected nonblank text");

export const ModelRefSchema = readonlyObject({ provider: z.string(), modelId: z.string() });
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const TOOL_CAPABILITIES = ["read", "write", "edit", "bash"] as const;
export const ToolCapabilitySchema = z.enum(TOOL_CAPABILITIES);
export type ToolCapability = z.infer<typeof ToolCapabilitySchema>;

export const PrincipalSchema = readonlyOutput(
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("orchestrator"), id: z.string() }),
    z.object({ kind: z.literal("worker"), id: z.string(), workId: z.string() }),
    z.object({ kind: z.literal("surface"), id: z.string(), surfaceId: z.string() }),
    z.object({ kind: z.literal("system"), id: z.string() }),
  ]),
);
export type Principal = z.infer<typeof PrincipalSchema>;

export const INBOX_ITEM_TYPES = ["proposal", "instruction", "question", "notice"] as const;
export const InboxItemTypeSchema = z.enum(INBOX_ITEM_TYPES);
export type InboxItemType = z.infer<typeof InboxItemTypeSchema>;

export const INBOX_ITEM_STATUSES = ["open", "accepted", "declined", "done"] as const;
export const InboxItemStatusSchema = z.enum(INBOX_ITEM_STATUSES);
export type InboxItemStatus = z.infer<typeof InboxItemStatusSchema>;

const inboxIdPrefix = "inbox-";
const uuid = z.uuid();
export const InboxItemIdSchema = z
  .string()
  .refine(
    (id) => id.startsWith(inboxIdPrefix) && uuid.safeParse(id.slice(inboxIdPrefix.length)).success,
    "Expected an inbox ID (inbox-<uuid>)",
  );
export const InboxItemSchema = readonlyObject({
  id: InboxItemIdSchema,
  type: InboxItemTypeSchema,
  title: nonblank,
  body: z.string().optional(),
  relatedId: InboxItemIdSchema.optional(),
  projectId: uuid.optional(),
  status: InboxItemStatusSchema,
  statusReason: z.string().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
  .refine(
    ({ type, status }) =>
      type === "proposal"
        ? status === "open" || status === "accepted" || status === "declined"
        : status === "open" || status === "done",
    {
      path: ["status"],
      message:
        "Proposals support open, accepted, or declined; other inbox items support open or done",
    },
  )
  .refine(
    ({ type, projectId }) => projectId === undefined || type === "question" || type === "notice",
    {
      path: ["projectId"],
      message: "Main inbox items must be questions or notices",
    },
  )
  .refine(
    ({ type, relatedId, projectId }) =>
      relatedId === undefined ||
      (projectId === undefined ? type === "instruction" : type === "question" || type === "notice"),
    {
      path: ["relatedId"],
      message:
        "Only project instructions and main questions or notices may have a related inbox item",
    },
  )
  .refine(({ type, statusReason }) => type === "proposal" || statusReason === undefined, {
    path: ["statusReason"],
    message: "Only proposals may have a status reason",
  });
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const TASK_STATUSES = ["open", "in_progress", "done", "blocked", "cancelled"] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskRecordSchema = readonlyObject({
  id: z.string(),
  title: nonblank,
  description: z.string().optional(),
  status: TaskStatusSchema,
  inboxItemIds: z.array(nonblank),
  createdAt: z.string(),
  updatedAt: z.string(),
  result: z.string().optional(),
}).refine((task) => task.status === "done" || task.result === undefined, {
  path: ["result"],
  message: "Only done tasks may have a result",
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

/** Completion is derived from current Task links, never stored on a proposal. */
export function isProposalComplete(item: InboxItem, tasks: Iterable<TaskRecord>): boolean {
  if (item.type !== "proposal" || item.status !== "accepted") {
    return false;
  }
  let hasLink = false;
  for (const task of tasks) {
    if (task.inboxItemIds.includes(item.id)) {
      if (task.status !== "done") {
        return false;
      }
      hasLink = true;
    }
  }
  return hasLink;
}

// WorkerWork specifies one delegation's execution; WorkRecord adds lifecycle state and a report.
export const WorkerWorkSchema = readonlyObject({
  id: z.string(),
  taskId: nonblank.optional(),
  objective: z.string(),
  context: z.string(),
  acceptanceCriteria: z.array(z.string()),
  capabilities: z.array(ToolCapabilitySchema),
  cwd: z.string(),
  maxTurns: z.int().min(1).max(200),
  model: ModelRefSchema,
  createdAt: z.string(),
});
export type WorkerWork = z.infer<typeof WorkerWorkSchema>;

export const WorkerReportStatusSchema = z.enum(["completed", "blocked", "failed"]);
export type WorkerReportStatus = z.infer<typeof WorkerReportStatusSchema>;

export const WorkerEvidenceSchema = readonlyObject({
  kind: z.enum(["file", "command", "test", "observation", "other"]),
  summary: z.string(),
  reference: z.string().optional(),
});
export type WorkerEvidence = z.infer<typeof WorkerEvidenceSchema>;

export const ArtifactReferenceSchema = readonlyObject({
  kind: z.string(),
  id: z.string(),
  title: z.string().optional(),
  uri: z.string().optional(),
});
export type ArtifactReference = z.infer<typeof ArtifactReferenceSchema>;

export const WorkerReportSchema = readonlyObject({
  status: WorkerReportStatusSchema,
  summary: z.string(),
  evidence: z.array(WorkerEvidenceSchema),
  artifacts: z.array(ArtifactReferenceSchema),
  uncertainties: z.array(z.string()),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;

export const WorkStatusSchema = z.enum(["queued", "running", "completed", "blocked", "failed"]);
export type WorkStatus = z.infer<typeof WorkStatusSchema>;

export const WorkRecordSchema = readonlyObject({
  work: WorkerWorkSchema,
  status: WorkStatusSchema,
  parentConversationId: z.string(),
  workerConversationId: z.string().optional(),
  report: WorkerReportSchema.optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});
export type WorkRecord = z.infer<typeof WorkRecordSchema>;

export const SurfaceEffectSchema = z.enum(["query", "mutation"]);
export type SurfaceEffect = z.infer<typeof SurfaceEffectSchema>;
export const SurfaceApprovalSchema = z.enum(["never", "required"]);
export type SurfaceApproval = z.infer<typeof SurfaceApprovalSchema>;

export const SurfaceCapabilityBindingSchema = readonlyObject({
  // Name exposed inside the surface program, for example an OpenUI Query tool name.
  name: z.string(),
  // Stable txtbx capability that the host gateway actually authorizes and executes.
  capability: z.string(),
  effect: SurfaceEffectSchema,
  approval: SurfaceApprovalSchema,
});
export type SurfaceCapabilityBinding = z.infer<typeof SurfaceCapabilityBindingSchema>;

export const SurfaceArtifactSchema = readonlyObject({
  id: z.string(),
  format: z.string(),
  version: z.string(),
  title: z.string().optional(),
  payload: JsonValueSchema,
  capabilities: z.array(SurfaceCapabilityBindingSchema),
  createdBy: PrincipalSchema,
  createdAt: z.string(),
  revision: nonnegativeInteger,
});
export type SurfaceArtifact = z.infer<typeof SurfaceArtifactSchema>;

export const CapabilityInvocationSchema = readonlyObject({
  id: z.string(),
  principal: PrincipalSchema,
  capability: z.string(),
  arguments: JsonObjectSchema,
  surfaceId: z.string().optional(),
  // Authorization must not substitute another binding that names the same capability.
  surfaceBindingName: z.string().optional(),
  surfaceBindingEffect: SurfaceEffectSchema.optional(),
  requestedAt: z.string(),
});
export type CapabilityInvocation = z.infer<typeof CapabilityInvocationSchema>;

const completedResultEntries = { status: z.literal("completed"), invocationId: z.string() };
const uncompletedResult = z.object({
  status: z.enum(["denied", "approval_required", "not_implemented", "failed"]),
  invocationId: z.string(),
  message: z.string(),
  approvalId: z.string().optional(),
});
export const CapabilityResultSchema = readonlyOutput(
  z.discriminatedUnion("status", [
    z.object({ ...completedResultEntries, value: JsonValueSchema }),
    uncompletedResult,
  ]),
);
export type CapabilityResult = z.infer<typeof CapabilityResultSchema>;

export const ApprovalRecordSchema = readonlyObject({
  id: z.string(),
  invocation: CapabilityInvocationSchema,
  status: z.enum(["pending", "approved", "rejected", "expired"]),
  reason: z.string(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
  result: CapabilityResultSchema.optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

function recordsById<Entry extends z.ZodType>(entry: Entry) {
  // Check the input before the record parser can silently strip __proto__.
  return z.preprocess(
    (input, ctx) => {
      if (!isPlainObject(input)) {
        ctx.addIssue({ code: "custom", message: "Expected an ID-keyed object" });
        return z.NEVER;
      }
      if (["constructor", "prototype", "__proto__"].some((key) => Object.hasOwn(input, key))) {
        ctx.addIssue({
          code: "custom",
          message: "IDs cannot be constructor, prototype, or __proto__",
        });
        return z.NEVER;
      }
      return input;
    },
    z.record(z.string(), entry),
  );
}

export const TxtbxLedgerSchema = readonlyObject({
  version: z.literal(1),
  inbox: recordsById(InboxItemSchema),
  tasks: recordsById(TaskRecordSchema),
  works: recordsById(WorkRecordSchema),
  approvals: recordsById(ApprovalRecordSchema),
});
export type TxtbxLedger = z.infer<typeof TxtbxLedgerSchema>;

export const EMPTY_LEDGER: TxtbxLedger = {
  version: 1,
  inbox: {},
  tasks: {},
  works: {},
  approvals: {},
};

export const SurfaceArtifactsSchema = recordsById(SurfaceArtifactSchema);
export type SurfaceArtifacts = z.infer<typeof SurfaceArtifactsSchema>;

export const TimelineCursorSchema = readonlyObject({ logId: z.string(), seq: nonnegativeInteger });
export type TimelineCursor = z.infer<typeof TimelineCursorSchema>;

const itemId = { itemId: z.string() };

/** Each event replaces the previous version of its item, if any. */
export const TimelineItemSchema = readonlyOutput(
  z.discriminatedUnion("type", [
    z.object({
      ...itemId,
      type: z.enum(["user.prompt", "orchestrator.message"]),
      text: z.string(),
    }),
    z.object({ ...itemId, type: z.literal("run.aborted") }),
    z.object({ ...itemId, type: z.literal("inbox.item"), record: InboxItemSchema }),
    z.object({ ...itemId, type: z.literal("task"), record: TaskRecordSchema }),
    z.object({ ...itemId, type: z.literal("work"), record: WorkRecordSchema }),
    z.object({ ...itemId, type: z.literal("surface"), artifact: SurfaceArtifactSchema }),
    z.object({ ...itemId, type: z.literal("approval"), record: ApprovalRecordSchema }),
    z.object({
      ...itemId,
      type: z.literal("invocation.result"),
      capability: z.string(),
      // Timeline outcomes omit completed query values, which can include the entire ledger.
      result: readonlyOutput(
        z.discriminatedUnion("status", [z.object(completedResultEntries), uncompletedResult]),
      ),
    }),
  ]),
);
export type TimelineItem = z.infer<typeof TimelineItemSchema>;

export const WorkerToolCallSchema = readonlyObject({
  callId: z.string(),
  name: z.string(),
  arguments: JsonObjectSchema,
});
export type WorkerToolCall = z.infer<typeof WorkerToolCallSchema>;

export const WorkerTimelineItemSchema = readonlyOutput(
  z.discriminatedUnion("type", [
    z.object({ ...itemId, type: z.literal("worker.prompt"), text: z.string() }),
    z.object({
      ...itemId,
      type: z.literal("worker.message"),
      text: z.string(),
      outcome: z.enum(["completed", "aborted", "error"]),
      toolCalls: readonlyOutput(z.array(WorkerToolCallSchema)),
    }),
    z.object({
      ...itemId,
      type: z.literal("worker.tool.result"),
      callId: z.string(),
      name: z.string(),
      text: z.string(),
      isError: z.boolean(),
    }),
  ]),
);
export type WorkerTimelineItem = z.infer<typeof WorkerTimelineItemSchema>;

const eventEntries = { cursor: TimelineCursorSchema };
export const TimelineEventSchema = readonlyObject({ ...eventEntries, item: TimelineItemSchema });
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;
export const WorkerTimelineEventSchema = readonlyObject({
  ...eventEntries,
  item: WorkerTimelineItemSchema,
});
export type WorkerTimelineEvent = z.infer<typeof WorkerTimelineEventSchema>;

const pageEntries = { hasMore: z.boolean(), nextBefore: TimelineCursorSchema.nullable() };
export const TimelinePageSchema = readonlyObject({
  ...pageEntries,
  events: readonlyOutput(z.array(TimelineEventSchema)),
});
export type TimelinePage = z.infer<typeof TimelinePageSchema>;
export const WorkerTimelinePageSchema = readonlyObject({
  ...pageEntries,
  events: readonlyOutput(z.array(WorkerTimelineEventSchema)),
});
export type WorkerTimelinePage = z.infer<typeof WorkerTimelinePageSchema>;

export const PartialTextSchema = readonlyObject({ ...itemId, text: z.string() });
export type PartialText = z.infer<typeof PartialTextSchema>;

export const TextDeltaSchema = readonlyObject({
  ...itemId,
  // Replace text from this UTF-16 offset onward.
  offset: nonnegativeInteger,
  delta: z.string(),
});
export type TextDelta = z.infer<typeof TextDeltaSchema>;

export const TextClearSchema = readonlyObject(itemId);
export type TextClear = z.infer<typeof TextClearSchema>;

/** Orchestrator run state, sent on every root SSE connection and on change (no event ID). */
export const RunStateSchema = readonlyObject({ active: z.boolean(), queued: nonnegativeInteger });
export type RunState = z.infer<typeof RunStateSchema>;

const streamSnapshotEntries = {
  cursor: TimelineCursorSchema,
  reset: z.boolean(),
  partial: PartialTextSchema.nullable(),
};

export const TimelineSnapshotSchema = readonlyObject({
  ...streamSnapshotEntries,
  timeline: TimelinePageSchema,
  ledger: TxtbxLedgerSchema,
});
export type TimelineSnapshot = z.infer<typeof TimelineSnapshotSchema>;

export const WorkerTimelineSnapshotSchema = readonlyObject({
  ...streamSnapshotEntries,
  timeline: WorkerTimelinePageSchema,
  workId: z.string(),
});
export type WorkerTimelineSnapshot = z.infer<typeof WorkerTimelineSnapshotSchema>;

export const ProjectRecordSchema = readonlyObject({
  id: uuid,
  name: nonblank,
  root: nonblank,
  createdAt: z.iso.datetime(),
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const ListProjectsResponseSchema = readonlyOutput(z.array(ProjectRecordSchema));

export const CreateProjectRequestSchema = readonlyObject({ name: nonblank, root: nonblank });
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const CreateInboxItemRequestSchema = readonlyObject({
  type: InboxItemTypeSchema,
  title: nonblank,
  body: z.string().optional(),
  creationKey: z.string().optional(),
});
export type CreateInboxItemRequest = z.infer<typeof CreateInboxItemRequestSchema>;

export const CreateInboxItemResponseSchema = InboxItemSchema;
export const ListInboxResponseSchema = readonlyOutput(z.array(InboxItemSchema));

export const RunRequestSchema = readonlyObject({
  prompt: nonblank,
  requestId: z.string().optional(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const InvokeRequestSchema = readonlyObject({
  surfaceId: nonblank,
  tool: nonblank,
  args: JsonObjectSchema.optional(),
  // When supplied, the stored binding must match the caller's dispatch path.
  effect: SurfaceEffectSchema.optional(),
  // Ambient renderer reads need not be recorded in the timeline.
  passive: z.boolean().optional(),
});
export type InvokeRequest = z.infer<typeof InvokeRequestSchema>;

export const TxtbxRunResultSchema = readonlyObject({
  status: z.enum(["done", "unanswered"]),
  answer: z.string(),
  reason: z.string().optional(),
  ledger: TxtbxLedgerSchema,
  surfaces: SurfaceArtifactsSchema,
});
export type TxtbxRunResult = z.infer<typeof TxtbxRunResultSchema>;

export const TxtbxAbortResultSchema = readonlyObject({ status: z.enum(["aborted", "idle"]) });
export type TxtbxAbortResult = z.infer<typeof TxtbxAbortResultSchema>;

/** The HTTP inspection response (not the SSE snapshot). */
export const TxtbxInspectionSchema = readonlyObject({
  rootConversationId: z.string(),
  cwd: z.string(),
  orchestratorModel: ModelRefSchema,
  workerModel: ModelRefSchema,
  ledger: TxtbxLedgerSchema,
  surfaces: SurfaceArtifactsSchema,
  liveTasks: nonnegativeInteger,
  queuedSubmissions: nonnegativeInteger,
  usage: JsonValueSchema,
  partial: PartialTextSchema.nullable(),
});
export type TxtbxInspection = z.infer<typeof TxtbxInspectionSchema>;

export const HealthResponseSchema = readonlyObject({ ok: z.literal(true) });
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const AuthTypeSchema = z.enum(["api_key", "oauth"]);
export type AuthType = z.infer<typeof AuthTypeSchema>;

export const ProviderAuthStatusSchema = readonlyObject({
  providerId: z.string(),
  name: z.string(),
  methods: readonlyOutput(
    z.array(readonlyObject({ type: AuthTypeSchema, name: z.string(), login: z.boolean() })),
  ),
  stored: readonlyObject({ type: AuthTypeSchema }).optional(),
  source: z.string().optional(),
  configured: z.boolean(),
  loginSessionId: z.string().optional(),
});
export type ProviderAuthStatus = z.infer<typeof ProviderAuthStatusSchema>;

export const AuthStatusResponseSchema = readonlyObject({
  providers: readonlyOutput(z.array(ProviderAuthStatusSchema)),
});
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;

const loginPromptEntries = { id: z.string(), message: z.string() };
export const LoginPromptSchema = readonlyOutput(
  z.discriminatedUnion("type", [
    z.object({
      ...loginPromptEntries,
      type: z.enum(["text", "secret", "manual_code"]),
      placeholder: z.string().optional(),
    }),
    z.object({
      ...loginPromptEntries,
      type: z.literal("select"),
      options: readonlyOutput(
        z.array(
          readonlyObject({ id: z.string(), label: z.string(), description: z.string().optional() }),
        ),
      ),
      default: z.string().optional(),
    }),
  ]),
);
export type LoginPrompt = z.infer<typeof LoginPromptSchema>;

export const LoginEventSchema = readonlyOutput(
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("info"),
      message: z.string(),
      links: readonlyOutput(
        z.array(readonlyObject({ url: z.string(), label: z.string().optional() })),
      ).optional(),
    }),
    z.object({ type: z.literal("auth_url"), url: z.string(), instructions: z.string().optional() }),
    z.object({
      type: z.literal("device_code"),
      userCode: z.string(),
      verificationUri: z.string(),
      verificationUriComplete: z.string().optional(),
      openBrowserOnConfirm: z.boolean().optional(),
      copyCodeOnConfirm: z.boolean().optional(),
      intervalSeconds: z.number().optional(),
      expiresInSeconds: z.number().optional(),
    }),
    z.object({ type: z.literal("progress"), message: z.string() }),
  ]),
);
export type LoginEvent = z.infer<typeof LoginEventSchema>;

export const LoginSessionSchema = readonlyObject({
  id: z.string(),
  providerId: z.string(),
  type: AuthTypeSchema,
  status: z.enum(["pending", "completed", "failed", "cancelled", "expired"]),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  prompt: LoginPromptSchema.optional(),
  events: readonlyOutput(z.array(LoginEventSchema)),
  error: z.string().optional(),
});
export type LoginSession = z.infer<typeof LoginSessionSchema>;

export const StartLoginRequestSchema = readonlyObject({
  providerId: nonblank,
  type: AuthTypeSchema,
});
export type StartLoginRequest = z.infer<typeof StartLoginRequestSchema>;

export const RespondLoginRequestSchema = readonlyObject({
  promptId: z.string(),
  value: z.string(),
});
export type RespondLoginRequest = z.infer<typeof RespondLoginRequestSchema>;

export const LogoutRequestSchema = readonlyObject({ providerId: nonblank });
export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;

export const LogoutResponseSchema = readonlyObject({
  providerId: z.string(),
  stored: z.literal(false),
});
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

export const ErrorResponseSchema = readonlyObject({
  error: z.string(),
  code: z.literal("legacy_prompt_unavailable").optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

// Internal contracts. These are not serialized by the daemon.
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type WorkerWorkInput = {
  readonly objective: string;
  readonly taskId?: string;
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
 * A provider may run the work in-process, in another process, through
 * ACP, or on another device. The host context is deliberately provider-owned:
 * Pi needs its tool invocation API to own the child conversation, while a
 * remote provider would need a transport handle instead.
 */
export interface WorkerPort<HostContext = unknown> {
  readonly name: string;
  readonly capabilities: Array<string>;
  delegate(work: WorkerWork, host: HostContext): Promise<WorkerReport>;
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
  | { readonly type: "work.started"; readonly workId: string }
  | {
      readonly type: "work.finished";
      readonly workId: string;
      readonly status: WorkStatus;
    }
  | { readonly type: "surface.published"; readonly surfaceId: string; readonly format: string }
  | {
      readonly type: "capability.decided";
      readonly invocationId: string;
      readonly decision: CapabilityDecision["kind"];
    };
