import { TOOL_CAPABILITIES } from "@txtbx/protocol";
import type {
  ArtifactReference,
  CapabilityDecision,
  CapabilityInvocation,
  CapabilityPolicy,
  JsonObject,
  JsonValue,
  ModelRef,
  Principal,
  SurfaceArtifact,
  SurfaceArtifactInput,
  SurfaceCapabilityBinding,
  ToolCapability,
  WorkerEvidence,
  WorkerReport,
  WorkerReportStatus,
  WorkerWork,
  WorkerWorkInput,
} from "@txtbx/protocol";

export const DEFAULT_CAPABILITY_POLICY: CapabilityPolicy = {
  allowedWorkerCapabilities: [...TOOL_CAPABILITIES],
  defaultWorkerCapabilities: ["read", "bash"],
  surfaceQueryCapabilities: [
    "txtbx.ledger.read",
    "txtbx.tasks.list",
    "txtbx.works.list",
    "txtbx.surfaces.list",
  ],
  surfaceMutationCapabilities: ["txtbx.worker.delegate"],
  requireApprovalForSurfaceMutations: true,
};

export class TxtbxValidationError extends Error {
  readonly issues: ReadonlyArray<string>;

  constructor(issues: ReadonlyArray<string>) {
    super(issues.join("; "));
    this.name = "TxtbxValidationError";
    this.issues = issues;
  }
}

export type NormalizeWorkerWorkOptions = {
  readonly id: string;
  readonly cwd: string;
  readonly model: ModelRef;
  readonly policy?: CapabilityPolicy;
  readonly now?: Date;
};

export function normalizeWorkerWork(
  input: WorkerWorkInput,
  options: NormalizeWorkerWorkOptions,
): WorkerWork {
  const policy = options.policy ?? DEFAULT_CAPABILITY_POLICY;
  const issues: Array<string> = [];
  const objective = input.objective.trim();
  if (objective.length === 0) {
    issues.push("objective must not be empty");
  }
  if (objective.length > 20_000) {
    issues.push("objective is too long");
  }

  const requestedCapabilities = unique(input.capabilities ?? policy.defaultWorkerCapabilities);
  for (const capability of requestedCapabilities) {
    if (!TOOL_CAPABILITIES.includes(capability)) {
      issues.push(`unknown tool capability: ${String(capability)}`);
    } else if (!policy.allowedWorkerCapabilities.includes(capability)) {
      issues.push(`tool capability is not allowed by host policy: ${capability}`);
    }
  }

  const maxTurns = input.maxTurns ?? 24;
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
    issues.push("maxTurns must be an integer between 1 and 200");
  }

  const acceptanceCriteria = (input.acceptanceCriteria ?? [])
    .map((criterion) => criterion.trim())
    .filter((criterion) => criterion.length > 0);
  if (acceptanceCriteria.length > 32) {
    issues.push("too many acceptance criteria");
  }

  if (issues.length > 0) {
    throw new TxtbxValidationError(issues);
  }

  return {
    id: options.id,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    objective,
    context: input.context?.trim() ?? "",
    acceptanceCriteria,
    capabilities: requestedCapabilities,
    cwd: options.cwd,
    maxTurns,
    model: options.model,
    createdAt: (options.now ?? new Date()).toISOString(),
  };
}

export function formatWorkerWorkPrompt(work: WorkerWork): string {
  const criteria =
    work.acceptanceCriteria.length === 0
      ? "- Complete the objective and report concrete evidence."
      : work.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n");
  const context = work.context.length === 0 ? "(none)" : work.context;

  return [
    "You are a txtbx worker. Complete only the work described below.",
    "Do not delegate to another agent. Do not ask the user questions; report blockers instead.",
    `Granted coding capabilities: ${work.capabilities.join(", ") || "(none)"}.`,
    "",
    "## Objective",
    work.objective,
    "",
    "## Context supplied by the orchestrator",
    context,
    "",
    "## Acceptance criteria",
    criteria,
    "",
    "## Required final report",
    "Return only one JSON object with this shape:",
    JSON.stringify(
      {
        status: "completed | blocked | failed",
        summary: "what happened, in a few sentences",
        evidence: [
          {
            kind: "file | command | test | observation | other",
            summary: "concrete evidence",
            reference: "optional path, command, or identifier",
          },
        ],
        artifacts: [{ kind: "file", id: "path-or-id", title: "optional title" }],
        uncertainties: ["anything the orchestrator should not assume"],
      },
      null,
      2,
    ),
  ].join("\n");
}

export function parseWorkerReport(text: string): WorkerReport {
  const parsed = parseJsonObject(extractJsonObject(text));
  if (parsed === undefined) {
    return {
      status: "blocked",
      summary: truncate(text.trim() || "Worker returned no report.", 4000),
      evidence: [],
      artifacts: [],
      uncertainties: ["Worker did not return the required JSON report."],
    };
  }

  const status = parseReportStatus(parsed.status);
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  if (status === undefined || summary.length === 0) {
    return {
      status: "blocked",
      summary: truncate(text.trim() || "Worker returned an invalid report.", 4000),
      evidence: [],
      artifacts: [],
      uncertainties: ["Worker report was missing a valid status or summary."],
    };
  }

  const evidence = parseEvidence(parsed.evidence);
  const artifacts = parseArtifacts(parsed.artifacts);
  const uncertainties = parseStringArray(parsed.uncertainties);
  if (evidence === undefined || artifacts === undefined || uncertainties === undefined) {
    return {
      status: "blocked",
      summary: truncate(text.trim() || "Worker returned an invalid report.", 4000),
      evidence: [],
      artifacts: [],
      uncertainties: ["Worker report evidence, artifacts, and uncertainties must be valid arrays."],
    };
  }
  return {
    status,
    summary: truncate(summary, 8000),
    evidence,
    artifacts,
    uncertainties: uncertainties.slice(0, 32),
  };
}

export type CreateSurfaceArtifactOptions = {
  readonly id: string;
  readonly principal: Principal;
  readonly now?: Date;
  readonly revision?: number;
};

export function createSurfaceArtifact(
  input: SurfaceArtifactInput,
  options: CreateSurfaceArtifactOptions,
): SurfaceArtifact {
  const issues: Array<string> = [];
  const format = input.format.trim();
  const version = input.version.trim();
  if (format.length === 0) {
    issues.push("surface format must not be empty");
  }
  if (version.length === 0) {
    issues.push("surface version must not be empty");
  }
  if (!isJsonValue(input.payload)) {
    issues.push("surface payload must be JSON");
  }

  const capabilities = (input.capabilities ?? []).map(normalizeSurfaceBinding);
  const names = new Set<string>();
  for (const binding of capabilities) {
    if (binding.name.length === 0) {
      issues.push("surface capability name must not be empty");
    }
    if (names.has(binding.name)) {
      issues.push(`duplicate surface capability: ${binding.name}`);
    }
    names.add(binding.name);
    if (binding.capability.length === 0) {
      issues.push(`surface capability ${binding.name} has no txtbx capability`);
    }
  }

  if (issues.length > 0) {
    throw new TxtbxValidationError(issues);
  }

  return {
    id: options.id,
    format,
    version,
    ...(input.title === undefined || input.title.trim().length === 0
      ? {}
      : { title: input.title.trim() }),
    payload: input.payload,
    capabilities,
    createdBy: options.principal,
    createdAt: (options.now ?? new Date()).toISOString(),
    revision: options.revision ?? 1,
  };
}

export type CapabilityDecisionContext = {
  readonly policy?: CapabilityPolicy;
  readonly workerCapabilities?: ReadonlyArray<ToolCapability>;
  readonly surfaceBinding?: SurfaceCapabilityBinding;
};

/**
 * The orchestrator does not execute file or shell tools. Worker coding
 * capabilities must be granted for the work. Surfaces never receive ambient
 * authority: a binding names one capability, and mutations pass policy here
 * before any adapter executes them.
 */
export function decideCapability(
  invocation: CapabilityInvocation,
  context: CapabilityDecisionContext = {},
): CapabilityDecision {
  const policy = context.policy ?? DEFAULT_CAPABILITY_POLICY;
  const capability = invocation.capability;

  if (isToolCapability(capability)) {
    if (invocation.principal.kind !== "worker") {
      return {
        kind: "deny",
        reason: `${invocation.principal.kind} principals may not execute tool capabilities directly`,
      };
    }
    if (!(context.workerCapabilities ?? []).includes(capability)) {
      return { kind: "deny", reason: `${capability} is not granted for this work` };
    }
    if (!policy.allowedWorkerCapabilities.includes(capability)) {
      return { kind: "deny", reason: `host policy does not allow ${capability}` };
    }
    return { kind: "allow", reason: "capability is granted for this work" };
  }

  if (invocation.principal.kind === "surface") {
    const binding = context.surfaceBinding;
    if (binding === undefined || binding.capability !== capability) {
      return { kind: "deny", reason: "surface has no binding for this capability" };
    }
    if (binding.effect === "query") {
      return policy.surfaceQueryCapabilities.includes(capability)
        ? { kind: "allow", reason: "surface query capability is allowlisted" }
        : { kind: "deny", reason: "surface query capability is not allowlisted" };
    }
    if (!policy.surfaceMutationCapabilities.includes(capability)) {
      return { kind: "deny", reason: "surface mutation capability is not allowlisted" };
    }
    if (binding.approval === "required" || policy.requireApprovalForSurfaceMutations) {
      return { kind: "approval_required", reason: "surface mutations require host approval" };
    }
    return { kind: "allow", reason: "surface mutation is allowlisted without approval" };
  }

  if (invocation.principal.kind === "orchestrator") {
    return [
      "txtbx.projects.list",
      "txtbx.project.create",
      "txtbx.inbox.list",
      "txtbx.inbox.send_to_project",
      "txtbx.inbox.send_to_main",
      "txtbx.inbox.update",
      "txtbx.task.create",
      "txtbx.task.update",
      "txtbx.tasks.list",
      "txtbx.works.list",
      "txtbx.worker.delegate",
      "txtbx.surface.publish",
    ].includes(capability)
      ? { kind: "allow", reason: "orchestrator capability is allowlisted" }
      : { kind: "deny", reason: "orchestrator capability is not allowlisted" };
  }

  if (invocation.principal.kind === "worker" && capability === "txtbx.inbox.send_proposal") {
    return { kind: "allow", reason: "workers may send proposals to the project inbox" };
  }

  return invocation.principal.kind === "system"
    ? { kind: "allow", reason: "system principal" }
    : { kind: "deny", reason: "capability is not allowlisted" };
}

export function isToolCapability(value: string): value is ToolCapability {
  return (TOOL_CAPABILITIES as ReadonlyArray<string>).includes(value);
}

export function toJsonValue(value: unknown): JsonValue {
  const parsed: unknown = structuredClone(value);
  if (!isJsonValue(parsed)) {
    throw new TxtbxValidationError(["value is not JSON"]);
  }
  return parsed;
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value !== "object" || value === undefined) {
    return false;
  }
  return Object.values(value).every(isJsonValue);
}

function normalizeSurfaceBinding(binding: SurfaceCapabilityBinding): SurfaceCapabilityBinding {
  return {
    name: binding.name.trim(),
    capability: binding.capability.trim(),
    effect: binding.effect,
    approval: binding.approval,
  };
}

function unique<T>(values: ReadonlyArray<T>): Array<T> {
  return [...new Set(values)];
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function extractJsonObject(text: string): string | undefined {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  return start >= 0 && end > start ? trimmed.slice(start, end + 1) : undefined;
}

function parseJsonObject(text: string | undefined): JsonObject | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && isJsonValue(value);
}

function parseReportStatus(value: JsonValue | undefined): WorkerReportStatus | undefined {
  return value === "completed" || value === "blocked" || value === "failed" ? value : undefined;
}

function parseStringArray(value: JsonValue | undefined): Array<string> | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseEvidence(value: JsonValue | undefined): Array<WorkerEvidence> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const evidence: Array<WorkerEvidence> = [];
  for (const item of value.slice(0, 64)) {
    if (
      !isJsonObject(item) ||
      typeof item.summary !== "string" ||
      item.summary.trim().length === 0 ||
      (item.reference !== undefined && typeof item.reference !== "string") ||
      !(
        item.kind === "file" ||
        item.kind === "command" ||
        item.kind === "test" ||
        item.kind === "observation" ||
        item.kind === "other"
      )
    ) {
      return undefined;
    }
    evidence.push({
      kind: item.kind,
      summary: truncate(item.summary, 2000),
      ...(typeof item.reference === "string" ? { reference: item.reference } : {}),
    });
  }
  return evidence;
}

function parseArtifacts(value: JsonValue | undefined): Array<ArtifactReference> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const artifacts: Array<ArtifactReference> = [];
  for (const item of value.slice(0, 64)) {
    if (
      !isJsonObject(item) ||
      typeof item.kind !== "string" ||
      item.kind.trim().length === 0 ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0 ||
      (item.title !== undefined && typeof item.title !== "string") ||
      (item.uri !== undefined && typeof item.uri !== "string")
    ) {
      return undefined;
    }
    artifacts.push({
      kind: item.kind,
      id: item.id,
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      ...(typeof item.uri === "string" ? { uri: item.uri } : {}),
    });
  }
  return artifacts;
}
