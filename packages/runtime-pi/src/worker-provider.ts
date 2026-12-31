import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure } from "@earendil-works/pi-durable";
import type { ConversationId, Extension, ToolExecutionApi } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  formatWorkerWorkPrompt,
  isToolCapability,
  parseWorkerReport,
  TxtbxValidationError,
} from "@txtbx/core";
import type {
  ThinkingLevel,
  WorkerPort,
  WorkerReport,
  WorkerWork,
  WorkRecord,
} from "@txtbx/protocol";
import { LedgerDoc, WorkDoc } from "./documents.ts";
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
 * owned by the orchestrator's delegate tool task, so abort and restart follow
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

  async delegate(work: WorkerWork, host: PiWorkerHost): Promise<WorkerReport> {
    const { api, context, rootConversationId } = host;
    const now = this.#options.now ?? (() => new Date());
    const selectedTools = (CodingTools.tools ?? []).filter(
      (tool) => isToolCapability(tool.name) && work.capabilities.includes(tool.name),
    );

    const childConversationId = await api.commit(async (tx) => {
      const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
      if (existing !== undefined) {
        return existing.id;
      }

      const ledger = await tx.doc(LedgerDoc, rootConversationId);
      if (work.taskId !== undefined && !Object.hasOwn(ledger.tasks, work.taskId)) {
        throw new TxtbxValidationError([`unknown task: ${work.taskId}`]);
      }
      const created = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId },
      });
      await configure(tx, created.id, {
        model: work.model,
        ...(this.#options.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: this.#options.thinkingLevel }),
        extensions: [this.#options.workerExtension, CodingTools, this.#options.guardExtension],
        tools: [...selectedTools, ...(this.#options.workerExtension.tools ?? [])],
        instructions: WORKER_INSTRUCTIONS,
        cwd: work.cwd,
        maxTurns: work.maxTurns,
      });

      await initializeTimeline(tx, created.id);
      const workDocument = await tx.doc(WorkDoc, created.id);
      workDocument.work = work;
      workDocument.status = "running";

      const record: WorkRecord = {
        work,
        status: "running",
        parentConversationId: String(api.conversationId),
        workerConversationId: String(created.id),
        updatedAt: now().toISOString(),
      };
      ledger.works = { ...ledger.works, [work.id]: record };
      await appendTimeline(tx, rootConversationId, {
        type: "work",
        itemId: work.id,
        record,
      });
      return created.id;
    }, context);

    await api.details({ workId: work.id, conversationId: childConversationId }, context);

    let report: WorkerReport;
    try {
      const child = await api.conversation(childConversationId, context);
      if (child === undefined) {
        throw new Error("worker conversation disappeared");
      }
      const submission = await child.submit(
        {
          type: "input",
          content: formatWorkerWorkPrompt(work),
          requestId: `txtbx:${work.id}`,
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
      const ledger = await tx.doc(LedgerDoc, rootConversationId);
      const previous = ledger.works[work.id];
      if (previous?.report !== undefined) {
        return previous.report;
      }
      const record: WorkRecord = {
        work: previous?.work ?? work,
        status: report.status,
        parentConversationId: previous?.parentConversationId ?? String(api.conversationId),
        workerConversationId: String(childConversationId),
        report,
        updatedAt: now().toISOString(),
      };
      const workDocument = await tx.doc(WorkDoc, childConversationId);
      workDocument.work = record.work;
      workDocument.status = report.status;
      workDocument.report = report;
      ledger.works = { ...ledger.works, [work.id]: record };
      await appendTimeline(tx, rootConversationId, {
        type: "work",
        itemId: work.id,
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
