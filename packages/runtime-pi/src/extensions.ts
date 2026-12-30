import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { copyJson } from "@earendil-works/chord/json";
import { defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import type { ConversationId, Extension } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str, unknown, unsafe } from "@earendil-works/pi-schema";
import {
  createSurfaceArtifact,
  decideCapability,
  isJsonValue,
  isToolCapability,
  toJsonValue,
  normalizeWorkerAssignment,
  TxtbxValidationError,
} from "@txtbx/core";
import { TOOL_CAPABILITIES } from "@txtbx/protocol";
import type { CapabilityPolicy, ModelRef, SurfaceArtifact, WorkerReport } from "@txtbx/protocol";
import { OPENUI_PROGRAM_GUIDE } from "@txtbx/surface-openui";
import { AssignmentDoc, SurfaceArtifactsDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";
import type { PiDurableWorkerProvider } from "./worker-provider.ts";

export const DELEGATE_WORKER_TOOL = "delegate_worker";
export const PUBLISH_SURFACE_TOOL = "publish_surface";

export type CoordinatorExtensionOptions = {
  readonly rootConversationId: () => ConversationId;
  readonly cwd: string;
  readonly workerModel: ModelRef;
  readonly policy: CapabilityPolicy;
  readonly workerProvider: PiDurableWorkerProvider;
  readonly now?: () => Date;
};

export function createCoordinatorExtension(options: CoordinatorExtensionOptions): Extension {
  const now = options.now ?? (() => new Date());

  const delegateWorker = defineTool({
    name: DELEGATE_WORKER_TOOL,
    description:
      "Delegate one bounded, self-contained assignment to an isolated worker and wait for its structured report. The coordinator has no direct file or shell tools.",
    parameters: obj({
      objective: str({ description: "The concrete outcome the worker must produce." }),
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
      assertCoordinatorCapability(options.policy, "txtbx.worker.delegate");
      const assignment = normalizeWorkerAssignment(
        {
          objective: args.objective,
          ...(args.context === undefined ? {} : { context: args.context }),
          ...(args.acceptanceCriteria === undefined
            ? {}
            : { acceptanceCriteria: args.acceptanceCriteria }),
          ...(args.capabilities === undefined ? {} : { capabilities: args.capabilities }),
          ...(args.maxTurns === undefined ? {} : { maxTurns: args.maxTurns }),
        },
        {
          id: `assignment-${api.taskId}`,
          cwd: resolveWorkerCwd(options.cwd, args.cwd),
          model: options.workerModel,
          policy: options.policy,
          now: now(),
        },
      );
      const report = await options.workerProvider.delegate(assignment, {
        api,
        context,
        rootConversationId: options.rootConversationId(),
      });
      return {
        output: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        structuredOutput: toJsonValue(report),
        details: { assignmentId: assignment.id, status: report.status },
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
      assertCoordinatorCapability(options.policy, "txtbx.surface.publish");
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
            principal: { kind: "coordinator", id: String(rootConversationId) },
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
    name: "txtbx-coordinator",
    tools: [delegateWorker, publishSurface],
    sections: [
      section(
        "txtbx-coordinator",
        () =>
          "The coordinator routes work to workers and publishes surface artifacts. It does not execute file or shell operations itself.",
      ),
    ],
  });
}

export function createWorkerExtension(): Extension {
  return defineExtension({
    name: "txtbx-worker",
    sections: [
      section(
        "txtbx-worker",
        () =>
          "This conversation is one isolated txtbx worker assignment. Finish with the JSON report requested in the assignment.",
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
          if (!isToolCapability(call.name)) {
            return { block: `workers may not call ${call.name}` };
          }
          const assignmentDocument = await api.snapshot(AssignmentDoc, api.conversationId, context);
          const assignment = assignmentDocument?.assignment;
          if (assignment === undefined) {
            return { block: "worker has no durable assignment" };
          }
          const decision = decideCapability(
            {
              id: call.id,
              principal: { kind: "worker", id: assignment.id, assignmentId: assignment.id },
              capability: call.name,
              arguments: {},
              requestedAt: new Date().toISOString(),
            },
            { policy: options.policy, workerCapabilities: assignment.capabilities },
          );
          if (decision.kind !== "allow") {
            return { block: decision.reason };
          }
          if (call.name === "read" || call.name === "write" || call.name === "edit") {
            const path = call.arguments.path;
            if (typeof path !== "string" || path.length === 0) {
              return { block: `${call.name} requires a path inside the txtbx root` };
            }
            if (!(await isPathInsideRoot(rootCwd, assignment.cwd, path))) {
              return { block: `${call.name} path escapes the txtbx root: ${path}` };
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

function assertCoordinatorCapability(policy: CapabilityPolicy, capability: string): void {
  const decision = decideCapability(
    {
      id: capability,
      principal: { kind: "coordinator", id: "txtbx-coordinator" },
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
  assignmentCwd: string,
  requestedPath: string,
): Promise<boolean> {
  const target = resolve(assignmentCwd, requestedPath);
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
