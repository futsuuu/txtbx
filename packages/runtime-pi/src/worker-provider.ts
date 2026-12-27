import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure } from "@earendil-works/pi-durable";
import type { ConversationId, Extension, ToolExecutionApi } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { formatWorkerAssignmentPrompt, isToolCapability, parseWorkerReport } from "@txtbx/core";
import type {
  AssignmentRecord,
  ThinkingLevel,
  WorkerAssignment,
  WorkerPort,
  WorkerReport,
} from "@txtbx/protocol";
import { AssignmentDoc, LedgerDoc } from "./documents.ts";
import { WORKER_INSTRUCTIONS } from "./prompts.ts";
import { appendTimeline, initializeTimeline } from "./timeline.ts";

export type PiWorkerHost = {
  readonly api: ToolExecutionApi;
  readonly context: Context;
  readonly rootConversationId: ConversationId;
};

export type PiDurableWorkerProviderOptions = {
  readonly workerExtension: Extension;
  readonly guardExtension: Extension;
  readonly thinkingLevel?: ThinkingLevel;
  readonly now?: () => Date;
};

/**
 * Pi Durable implementation of the worker seam. The child conversation is
 * owned by the coordinator's delegate tool task, so abort and restart follow
 * Pi Durable ownership instead of txtbx inventing a second lifecycle.
 */
export class PiDurableWorkerProvider implements WorkerPort<PiWorkerHost> {
  readonly name = "pi-durable-child-conversation";
  readonly capabilities: Array<string> = [
    "foreground",
    "durable",
    "isolated-context",
    "tool-allowlist",
  ];

  readonly #options: PiDurableWorkerProviderOptions;

  constructor(options: PiDurableWorkerProviderOptions) {
    this.#options = options;
  }

  async delegate(assignment: WorkerAssignment, host: PiWorkerHost): Promise<WorkerReport> {
    const { api, context, rootConversationId } = host;
    const now = this.#options.now ?? (() => new Date());
    const selectedTools = (CodingTools.tools ?? []).filter(
      (tool) => isToolCapability(tool.name) && assignment.capabilities.includes(tool.name),
    );

    const childConversationId = await api.commit(async (tx) => {
      const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
      if (existing !== undefined) {
        return existing.id;
      }

      const created = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId },
      });
      await configure(tx, created.id, {
        model: assignment.model,
        ...(this.#options.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: this.#options.thinkingLevel }),
        extensions: [this.#options.workerExtension, CodingTools, this.#options.guardExtension],
        tools: selectedTools,
        instructions: WORKER_INSTRUCTIONS,
        cwd: assignment.cwd,
        maxTurns: assignment.maxTurns,
      });

      await initializeTimeline(tx, created.id);
      const assignmentDocument = await tx.doc(AssignmentDoc, created.id);
      assignmentDocument.assignment = assignment;
      assignmentDocument.status = "running";

      const ledger = (await tx.doc(LedgerDoc, rootConversationId)) as {
        assignments: Record<string, AssignmentRecord>;
      };
      const record: AssignmentRecord = {
        assignment,
        status: "running",
        parentConversationId: String(api.conversationId),
        workerConversationId: String(created.id),
        updatedAt: now().toISOString(),
      };
      ledger.assignments = { ...ledger.assignments, [assignment.id]: record };
      await appendTimeline(tx, rootConversationId, {
        type: "assignment",
        itemId: assignment.id,
        record,
      });
      return created.id;
    }, context);

    await api.details(
      { assignmentId: assignment.id, conversationId: childConversationId },
      context,
    );

    let report: WorkerReport;
    try {
      const child = await api.conversation(childConversationId, context);
      if (child === undefined) {
        throw new Error("worker conversation disappeared");
      }
      const submission = await child.submit(
        {
          type: "input",
          content: formatWorkerAssignmentPrompt(assignment),
          requestId: `txtbx:${assignment.id}`,
        },
        context,
      );
      const settled = await submission.wait(context);
      if (settled.status === "done" && settled.type === "input") {
        const answer = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
        report = parseWorkerReport(assistantEntryText(answer));
      } else {
        const reason =
          settled.status === "unanswered" && "reason" in settled ? settled.reason : settled.status;
        report = {
          status: "failed",
          summary: `Worker run ended without an answer (${String(reason)}).`,
          evidence: [],
          artifacts: [],
          uncertainties: ["The worker conversation remains in durable storage for inspection."],
        };
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      report = {
        status: "failed",
        summary: error instanceof Error ? error.message : String(error),
        evidence: [],
        artifacts: [],
        uncertainties: ["The delegate tool caught this failure before a worker report arrived."],
      };
    }

    return api.commit(async (tx) => {
      const ledger = (await tx.doc(LedgerDoc, rootConversationId)) as {
        assignments: Record<string, AssignmentRecord>;
      };
      const previous = ledger.assignments[assignment.id];
      if (previous?.report !== undefined) {
        return previous.report;
      }
      const record: AssignmentRecord = {
        assignment: previous?.assignment ?? assignment,
        status: report.status,
        parentConversationId: previous?.parentConversationId ?? String(api.conversationId),
        workerConversationId: String(childConversationId),
        report,
        updatedAt: now().toISOString(),
      };
      const assignmentDocument = await tx.doc(AssignmentDoc, childConversationId);
      assignmentDocument.assignment = record.assignment;
      assignmentDocument.status = report.status;
      assignmentDocument.report = report;
      ledger.assignments = { ...ledger.assignments, [assignment.id]: record };
      await appendTimeline(tx, rootConversationId, {
        type: "assignment",
        itemId: assignment.id,
        record,
      });
      return report;
    }, context);
  }
}

export function assistantEntryText(
  entry: { readonly model?: ReadonlyArray<unknown> } | undefined,
): string {
  const message = entry?.model?.find(
    (candidate): candidate is { role: "assistant"; content: ReadonlyArray<unknown> } =>
      typeof candidate === "object" &&
      candidate !== null &&
      "role" in candidate &&
      candidate.role === "assistant" &&
      "content" in candidate &&
      Array.isArray(candidate.content),
  );
  if (message === undefined) {
    return "";
  }
  return message.content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "CanceledError");
}
