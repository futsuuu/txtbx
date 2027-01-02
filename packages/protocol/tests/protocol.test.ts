import { describe, expect, it } from "vite-plus/test";
import { ZodError } from "zod/v4";
import {
  CapabilityResultSchema,
  CreateInboxItemRequestSchema,
  CreateInboxItemResponseSchema,
  EMPTY_LEDGER,
  INBOX_ITEM_STATUSES,
  INBOX_ITEM_TYPES,
  InvokeRequestSchema,
  isProposalComplete,
  JsonObjectSchema,
  JsonValueSchema,
  ListInboxResponseSchema,
  parseWire,
  PrincipalSchema,
  RunRequestSchema,
  safeParseWire,
  SurfaceArtifactsSchema,
  TaskRecordSchema,
  TextClearSchema,
  TextDeltaSchema,
  TimelineItemSchema,
  TimelineSnapshotSchema,
  TOOL_CAPABILITIES,
  TxtbxLedgerSchema,
  WorkerTimelineItemSchema,
  WorkerTimelineSnapshotSchema,
  WorkerWorkSchema,
} from "../src/index.ts";

const cursor = { logId: "a6a21666-3ef7-4920-b0a2-7f34da0209a7", seq: 7 };
const at = "2027-01-01T00:00:00.000Z";
const proposal = {
  type: "proposal",
  id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b903",
  title: "Explain the workspace",
  status: "accepted",
  createdAt: at,
  updatedAt: at,
};
const task = {
  id: "task-1",
  title: "Learn about the workspace",
  description: "Identify the project",
  status: "done",
  inboxItemIds: [proposal.id],
  createdAt: at,
  updatedAt: at,
  result: "Identified the project",
};
const workRecord = {
  work: {
    id: "work-1",
    taskId: task.id,
    objective: "Inspect the workspace",
    context: "",
    acceptanceCriteria: ["Report findings"],
    capabilities: ["read"],
    cwd: "/workspace",
    maxTurns: 3,
    model: { provider: "demo", modelId: "demo" },
    createdAt: at,
  },
  status: "completed",
  parentConversationId: "1",
  workerConversationId: "2",
  report: {
    status: "completed",
    summary: "Inspected files",
    evidence: [{ kind: "file", summary: "Read the README", reference: "README.md" }],
    artifacts: [{ kind: "file", id: "README.md", uri: "file:///workspace/README.md" }],
    uncertainties: [],
  },
  updatedAt: at,
};
const surface = {
  id: "s1",
  format: "demo",
  version: "1",
  payload: { sections: ["summary", { expanded: false, note: null }] },
  capabilities: [
    { name: "save", capability: "demo.save", effect: "mutation", approval: "required" },
  ],
  createdBy: { kind: "orchestrator", id: "1" },
  createdAt: at,
  revision: 1,
};
const approval = {
  id: "p1",
  invocation: {
    id: "i1",
    principal: { kind: "surface", id: "surface:s1", surfaceId: "s1" },
    capability: "demo.save",
    arguments: { rows: [{ text: "example", score: 1 }] },
    surfaceId: "s1",
    surfaceBindingName: "save",
    requestedAt: at,
  },
  status: "approved",
  reason: "Approved",
  createdAt: at,
  decidedAt: at,
  result: { status: "completed", invocationId: "i1", value: { saved: true } },
};

const rootItems = [
  { itemId: "u1", type: "user.prompt", text: "Inspect the workspace" },
  { itemId: "c1", type: "orchestrator.message", text: "Done" },
  { itemId: "r1", type: "run.aborted" },
  { itemId: proposal.id, type: "inbox.item", record: proposal },
  { itemId: task.id, type: "task", record: task },
  { itemId: "work-1", type: "work", record: workRecord },
  { itemId: "s1", type: "surface", artifact: surface },
  { itemId: "p1", type: "approval", record: approval },
  {
    itemId: "i1",
    type: "invocation.result",
    capability: "demo.save",
    result: { status: "completed", invocationId: "i1" },
  },
  {
    itemId: "i2",
    type: "invocation.result",
    capability: "demo.save",
    result: {
      status: "approval_required",
      invocationId: "i2",
      message: "Pending",
      approvalId: "p2",
    },
  },
];
const workerItems = [
  { itemId: "wp1", type: "worker.prompt", text: "Read the README" },
  {
    itemId: "wm1",
    type: "worker.message",
    text: "Reading",
    outcome: "completed",
    toolCalls: [{ callId: "call1", name: "read", arguments: { path: "README.md" } }],
  },
  {
    itemId: "wt1",
    type: "worker.tool.result",
    callId: "call1",
    name: "read",
    text: "Hello",
    isError: false,
  },
];

function page(items: ReadonlyArray<unknown>) {
  return {
    events: items.map((item, i) => ({ cursor: { ...cursor, seq: cursor.seq + i }, item })),
    hasMore: true,
    nextBefore: cursor,
  };
}

describe("protocol constants", () => {
  it("starts with an empty versioned ledger", () => {
    expect(EMPTY_LEDGER).toEqual({ version: 1, inbox: {}, tasks: {}, works: {}, approvals: {} });
    expect(TOOL_CAPABILITIES).toEqual(["read", "write", "edit", "bash"]);
  });
});

describe("principal wire schema", () => {
  it("requires workers to identify their work", () => {
    const worker = { kind: "worker", id: "worker-1" };
    const principal = { ...worker, workId: "work-1" };
    expect(parseWire(PrincipalSchema, principal)).toEqual(principal);
    expect(safeParseWire(PrincipalSchema, worker).success).toBe(false);
  });
});

describe("inbox wire schemas", () => {
  it("accepts creation fields but not a caller-supplied triage decision", () => {
    const input = {
      type: "proposal",
      title: "  Fix the icon  ",
      body: "It flickers",
      creationKey: "icon",
    };
    expect(
      parseWire(CreateInboxItemRequestSchema, {
        ...input,
        status: "accepted",
        projectId: "06ab83c8-f000-4646-855b-4cdf4189b904",
      }),
    ).toEqual(input);
    expect(safeParseWire(CreateInboxItemRequestSchema, { ...input, title: "  " }).success).toBe(
      false,
    );
    expect(safeParseWire(CreateInboxItemRequestSchema, { ...input, type: undefined }).success).toBe(
      false,
    );
    expect(
      safeParseWire(CreateInboxItemRequestSchema, { ...input, type: "reminder" }).success,
    ).toBe(false);
    for (const type of INBOX_ITEM_TYPES) {
      expect(parseWire(CreateInboxItemRequestSchema, { ...input, type })).toEqual({
        ...input,
        type,
      });
    }
  });

  it.each([
    ["proposal", ["open", "accepted", "declined"]],
    ["instruction", ["open", "done"]],
    ["question", ["open", "done"]],
    ["notice", ["open", "done"]],
  ] as const)("allows only the expected statuses and reasons for %s", (type, allowed) => {
    for (const status of INBOX_ITEM_STATUSES) {
      const record = { ...proposal, type, status };
      const valid = allowed.some((value) => value === status);
      expect(safeParseWire(CreateInboxItemResponseSchema, record).success).toBe(valid);
      expect(
        safeParseWire(CreateInboxItemResponseSchema, { ...record, statusReason: "Reason" }).success,
      ).toBe(valid && type === "proposal");
    }
  });

  it("parses mutation and list responses without treating completion as a status", () => {
    expect(parseWire(CreateInboxItemResponseSchema, proposal)).toEqual(proposal);
    expect(parseWire(ListInboxResponseSchema, [proposal])).toEqual([proposal]);
    for (const id of [proposal.id.replace("inbox-", "request-"), "inbox-not-a-uuid"]) {
      expect(safeParseWire(CreateInboxItemResponseSchema, { ...proposal, id }).success).toBe(false);
    }
    expect(safeParseWire(ListInboxResponseSchema, [{ ...proposal, status: "done" }]).success).toBe(
      false,
    );
    const reply = {
      ...proposal,
      type: "instruction",
      status: "open",
      relatedId: "inbox-06ab83c8-f000-4646-855b-4cdf4189b904",
    };
    expect(parseWire(CreateInboxItemResponseSchema, reply)).toEqual(reply);
    expect(
      safeParseWire(CreateInboxItemResponseSchema, { ...reply, relatedId: "inbox-invalid" })
        .success,
    ).toBe(false);
  });

  it("validates routing metadata and related IDs for the intended recipient", () => {
    const projectId = "06ab83c8-f000-4646-855b-4cdf4189b904";
    const relatedId = `inbox-${projectId}`;
    for (const type of INBOX_ITEM_TYPES) {
      const record = { ...proposal, type, status: "open" };
      const main = type === "question" || type === "notice";
      const routed = { ...record, projectId, relatedId };
      const result = safeParseWire(ListInboxResponseSchema, [routed]);
      if (main) {
        expect(result.success && result.data).toEqual([routed]);
        expect(
          safeParseWire(ListInboxResponseSchema, [{ ...routed, relatedId: undefined }]).success,
        ).toBe(true);
      } else {
        expect(result.success).toBe(false);
        expect(safeParseWire(ListInboxResponseSchema, [{ ...record, projectId }]).success).toBe(
          false,
        );
      }
      expect(safeParseWire(ListInboxResponseSchema, [{ ...record, relatedId }]).success).toBe(
        type === "instruction",
      );
    }
    const notice = { ...proposal, type: "notice", status: "open", projectId, relatedId };
    for (const invalid of [
      { ...notice, projectId: "not-a-uuid" },
      { ...notice, relatedId: projectId },
    ]) {
      expect(safeParseWire(ListInboxResponseSchema, [invalid]).success).toBe(false);
    }
  });

  it("derives proposal completion from the current statuses of all linked tasks", () => {
    const accepted = parseWire(CreateInboxItemResponseSchema, proposal);
    const done = parseWire(TaskRecordSchema, task);
    const unrelated = { ...done, id: "unrelated", inboxItemIds: [], status: "open" as const };
    expect(isProposalComplete(accepted, [done, unrelated])).toBe(true);
    expect(isProposalComplete(accepted, [unrelated])).toBe(false);
    for (const status of ["open", "in_progress", "blocked", "cancelled"] as const) {
      const unfinished = { ...done, id: "added", status, result: undefined };
      expect(isProposalComplete(accepted, [done, unfinished])).toBe(false);
    }
    expect(isProposalComplete({ ...accepted, status: "declined" }, [done])).toBe(false);
    expect(isProposalComplete({ ...accepted, type: "instruction", status: "done" }, [done])).toBe(
      false,
    );
  });
});

describe("ledger wire schemas", () => {
  it("rejects results on non-done tasks", () => {
    expect(safeParseWire(TaskRecordSchema, { ...task, status: "open" }).success).toBe(false);
  });
  it.each([0, 1.5, 201])("rejects maxTurns of %s", (maxTurns) => {
    expect(safeParseWire(WorkerWorkSchema, { ...workRecord.work, maxTurns }).success).toBe(false);
  });

  it.each([1, 200])("accepts maxTurns of %s", (maxTurns) => {
    expect(parseWire(WorkerWorkSchema, { ...workRecord.work, maxTurns }).maxTurns).toBe(maxTurns);
  });

  it.each(["constructor", "prototype", "__proto__"])("rejects the ledger ID %s", (id) => {
    for (const [map, entry] of [
      ["inbox", proposal],
      ["tasks", task],
      ["works", workRecord],
      ["approvals", approval],
    ] as const) {
      expect(
        safeParseWire(TxtbxLedgerSchema, { ...EMPTY_LEDGER, [map]: { [id]: entry } }).success,
      ).toBe(false);
    }
  });
});

describe("surface artifact index schema", () => {
  it("parses ID-keyed surface artifacts separately from the ledger", () => {
    const surfaces = { s1: surface };
    expect(parseWire(SurfaceArtifactsSchema, surfaces)).toEqual(surfaces);
    expect(parseWire(TxtbxLedgerSchema, { ...EMPTY_LEDGER, surfaces })).toEqual(EMPTY_LEDGER);
  });

  it.each(["constructor", "prototype", "__proto__"])("rejects the artifact ID %s", (id) => {
    expect(safeParseWire(SurfaceArtifactsSchema, { [id]: surface }).success).toBe(false);
  });
});

describe("timeline wire schemas", () => {
  it("strips unknown fields from named variants but keeps shared opaque data intact", () => {
    const shared = { future: true };
    const value = { first: shared, second: shared };
    const outcome = { status: "completed", invocationId: "i1", future: true, value };
    const parsed = parseWire(CapabilityResultSchema, outcome);
    expect(parsed).toEqual({ status: "completed", invocationId: "i1", value });
    if (parsed.status === "completed") {
      expect(parsed.value).toBe(value);
    }
    const item = { itemId: "i1", type: "invocation.result", capability: "demo.save" };
    expect(parseWire(TimelineItemSchema, { ...item, result: outcome })).toEqual({
      ...item,
      result: { status: "completed", invocationId: "i1" },
    });
  });

  it("parses a root snapshot with a full ledger and every root item variant", () => {
    const snapshot = {
      ledger: {
        version: 1,
        inbox: { [proposal.id]: proposal },
        tasks: { [task.id]: task },
        works: { "work-1": workRecord },
        approvals: { p1: approval },
      },
      timeline: page(rootItems),
      cursor: { ...cursor, seq: cursor.seq + rootItems.length - 1 },
      reset: false,
      partial: { itemId: "next-message", text: "Next…" },
    };
    expect(parseWire(TimelineSnapshotSchema, snapshot)).toEqual(snapshot);
    const badApproval = {
      ...approval,
      invocation: {
        ...approval.invocation,
        principal: { kind: "surface", id: "missing-surface-id" },
      },
    };
    for (const changes of [{ version: 2 }, { works: [] }, { approvals: { p1: badApproval } }]) {
      const ledger = { ...snapshot.ledger, ...changes };
      expect(safeParseWire(TimelineSnapshotSchema, { ...snapshot, ledger }).success).toBe(false);
    }
  });

  it("parses a worker snapshot and keeps root and worker item variants distinct", () => {
    const snapshot = {
      timeline: page(workerItems),
      workId: "work-1",
      cursor: { ...cursor, seq: cursor.seq + workerItems.length - 1 },
      reset: true,
      partial: null,
    };
    expect(parseWire(WorkerTimelineSnapshotSchema, snapshot)).toEqual(snapshot);
    expect(
      safeParseWire(WorkerTimelineSnapshotSchema, { ...snapshot, timeline: page(rootItems) })
        .success,
    ).toBe(false);
    expect(
      safeParseWire(WorkerTimelineItemSchema, {
        itemId: "worker",
        type: "worker.message",
        outcome: "completed",
        text: "No tool calls field",
      }).success,
    ).toBe(false);
    expect(
      safeParseWire(TimelineItemSchema, { itemId: "approval", type: "approval" }).success,
    ).toBe(false);
  });

  it("requires completed query values on HTTP results but not on timeline outcomes", () => {
    const outcome = { status: "completed", invocationId: "i1" };
    expect(safeParseWire(CapabilityResultSchema, outcome).success).toBe(false);
    expect(parseWire(CapabilityResultSchema, { ...outcome, value: null })).toEqual({
      ...outcome,
      value: null,
    });
  });

  it("parses deeply nested arrays as completed result values", () => {
    let value: unknown = true;
    for (let i = 0; i < 10_000; i++) {
      value = [value];
    }
    const parsed = safeParseWire(CapabilityResultSchema, {
      status: "completed",
      invocationId: "i1",
      value,
    });
    expect(parsed.success && parsed.data.status).toBe("completed");
    if (parsed.success && parsed.data.status === "completed") {
      expect(parsed.data.value).toBe(value);
    }
  });

  it("rejects cyclic array values with a validation error", () => {
    const value: Array<unknown> = [];
    value.push(value);
    const result = { status: "completed", invocationId: "i1", value };
    const parsed = safeParseWire(CapabilityResultSchema, result);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error).toBeInstanceOf(ZodError);
      expect(parsed.error.issues[0]?.path).toEqual(["value"]);
    }
    expect(() => parseWire(CapabilityResultSchema, result)).toThrow(ZodError);
  });

  it("validates text deltas and clears", () => {
    const delta = { itemId: "c1", offset: "🌱".length, delta: " grows" };
    expect(parseWire(TextDeltaSchema, delta)).toEqual(delta);
    expect(parseWire(TextClearSchema, { itemId: delta.itemId })).toEqual({ itemId: delta.itemId });
    for (const offset of [-1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
      expect(safeParseWire(TextDeltaSchema, { ...delta, offset }).success).toBe(false);
    }
    expect(safeParseWire(TextClearSchema, {}).success).toBe(false);
  });
});

describe("HTTP request schemas", () => {
  it("ignores extra envelope fields and does not normalize valid text", () => {
    expect(
      parseWire(RunRequestSchema, { prompt: " Read the README ", requestId: "", future: true }),
    ).toEqual({ prompt: " Read the README ", requestId: "" });
    const args = {
      nested: [1, false, null, { text: "Example" }],
      ["__proto__"]: "data",
      constructor: "data",
      prototype: "data",
    };
    const invoke = { surfaceId: "s1", tool: "save", args };
    expect(parseWire(InvokeRequestSchema, { ...invoke, principal: { kind: "system" } })).toEqual(
      invoke,
    );
    expect(parseWire(JsonValueSchema, [args])).toEqual([args]);
  });

  it("validates deeply nested args without imposing a depth limit", () => {
    let args: object = { value: true };
    for (let i = 0; i < 10_000; i++) {
      args = { nested: [args] };
    }
    expect(parseWire(InvokeRequestSchema, { surfaceId: "s1", tool: "save", args }).args).toBe(args);
    const cyclic = { self: {} };
    cyclic.self = cyclic;
    expect(safeParseWire(JsonObjectSchema, cyclic).success).toBe(false);
  });

  it("rejects malformed request bodies and non-JSON values", () => {
    for (const body of [null, [], { prompt: "\n" }, { prompt: "Read", requestId: 42 }]) {
      expect(safeParseWire(RunRequestSchema, body).success).toBe(false);
    }
    for (const args of [null, [], { value: [Number.POSITIVE_INFINITY] }, { value: undefined }]) {
      expect(
        safeParseWire(InvokeRequestSchema, { surfaceId: "s1", tool: "save", args }).success,
      ).toBe(false);
    }
    expect(safeParseWire(InvokeRequestSchema, { surfaceId: "s1", tool: " " }).success).toBe(false);
    expect(safeParseWire(JsonObjectSchema, { ["__proto__"]: undefined }).success).toBe(false);
    expect(safeParseWire(JsonValueSchema, new Date(at)).success).toBe(false);
  });
});
