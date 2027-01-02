import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure, defineTask } from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationHandle,
  ConversationId,
  Extension,
  TaskRuntime,
  ToolExecutionApi,
  Tx,
} from "@earendil-works/pi-durable";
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
import { AbortProjectionDoc, LedgerDoc, WorkDoc } from "./documents.ts";
import { WORKER_INSTRUCTIONS } from "./prompts.ts";
import { appendTimeline, initializeTimeline } from "./timeline.ts";

export const WORKER_TASK_KIND = "txtbx.worker";
export const WORK_FINISHED_ENTRY = "txtbx.work-finished";
export const WORK_FINISHED_NOTICE = "Txtbx work finished: ";

type Checkpoint = { phase: "run" };
type WorkerTaskRuntime = TaskRuntime<WorkerWork, Checkpoint, null, Record<never, never>>;

export type PiWorkerHost = {
  readonly child: ConversationHandle;
  readonly runtime: WorkerTaskRuntime;
  readonly context: Context;
};

export type PiDurableWorkerProviderOptions = {
  readonly rootConversation: () => Conversation;
  readonly workerExtension: Extension;
  readonly guardExtension: Extension;
  readonly thinkingLevel?: ThinkingLevel;
  readonly now?: () => Date;
};

export class PiDurableWorkerProvider implements WorkerPort<PiWorkerHost> {
  readonly name = "pi-durable-child-conversation";
  readonly capabilities: Array<string> = [
    "background",
    "durable",
    "isolated-context",
    "tool-allowlist",
  ];

  readonly #options: PiDurableWorkerProviderOptions;
  readonly #now: () => Date;

  constructor(options: PiDurableWorkerProviderOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
  }

  readonly task = defineTask<WorkerWork, Checkpoint, null>({
    name: WORKER_TASK_KIND,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async ({ input: work }, runtime, context) => {
        const root = this.#options.rootConversation();
        const childId = await ownedWorkerId(runtime, context);
        const child =
          childId === undefined ? undefined : await runtime.conversation(childId, context);
        const report =
          child === undefined
            ? failedReport("Worker conversation disappeared.")
            : await this.delegate(work, { child, runtime, context });
        await runtime.commit(async (tx) => {
          const ledger = await tx.doc(LedgerDoc, root.id);
          const previous = ledger.works[work.id];
          if (previous?.status === "running") {
            await this.#finish(tx, previous, childId, report);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: async ({ input: work }, runtime, context) => {
      const root = this.#options.rootConversation();
      await runtime.commit(async (tx) => {
        const child = (await tx.scanConversations({ ownerTaskId: runtime.taskId }, 1)).items[0];
        const { works } = await tx.doc(LedgerDoc, root.id);
        const previous = works[work.id];
        if (previous?.status === "running") {
          const record: WorkRecord = {
            ...previous,
            status: "failed",
            error: "aborted",
            updatedAt: this.#now().toISOString(),
          };
          works[work.id] = record;
          if (child !== undefined) {
            (await tx.doc(WorkDoc, child.id)).status = "failed";
          }
          const projection = await tx.doc(AbortProjectionDoc, root.id);
          if (projection.pending !== undefined) {
            projection.pending.workStopped = true;
          }
          await appendTimeline(tx, root.id, { type: "work", itemId: work.id, record });
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });

  async reconcile(workId: string, context: Context): Promise<void> {
    const root = this.#options.rootConversation();
    await root.commit(async (tx) => {
      const { works } = await tx.doc(LedgerDoc, root.id);
      const work = works[workId];
      if (work?.status !== "running" || work.workerConversationId === undefined) {
        return;
      }
      // The provider stores its child conversation's Pi ID in the wire record.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const childId = Number(work.workerConversationId) as ConversationId;
      const child = await tx.conversation(childId);
      const owner = child?.owner === undefined ? undefined : await tx.task(child.owner.taskId);
      if (
        owner !== undefined &&
        (owner.kind !== WORKER_TASK_KIND || owner.state.status !== "terminal")
      ) {
        return;
      }
      const outcome = owner?.state.outcome;
      const error =
        outcome?.status === "faulted" || outcome?.status === "failed"
          ? outcome.error.message
          : "Worker execution owner ended or disappeared without recording a result.";
      await this.#finish(tx, work, child?.id, failedReport(error), error);
    }, context);
  }

  async #finish(
    tx: Tx,
    previous: WorkRecord,
    childId: ConversationId | undefined,
    report: WorkerReport,
    error?: string,
  ): Promise<void> {
    const root = this.#options.rootConversation();
    const workId = previous.work.id;
    const { works } = await tx.doc(LedgerDoc, root.id);
    const notice = { workId, status: report.status };
    // Blockers and failures can change the current work. Keep queued notices
    // for committed reports even if the orchestrator aborts its run.
    await root.admit(tx, {
      type: "input",
      whenBusy: report.status === "completed" ? "followUp" : "steer",
      onAbort: "keep",
      content: `${WORK_FINISHED_NOTICE}${JSON.stringify(notice)}`,
      entry: { kind: WORK_FINISHED_ENTRY, data: notice },
    });
    const record: WorkRecord = {
      ...previous,
      status: report.status,
      report,
      ...(error === undefined ? {} : { error }),
      updatedAt: this.#now().toISOString(),
    };
    if (childId !== undefined) {
      const document = await tx.doc(WorkDoc, childId);
      document.status = report.status;
      document.report = report;
    }
    works[workId] = record;
    await appendTimeline(tx, root.id, { type: "work", itemId: workId, record });
  }

  async start(work: WorkerWork, api: ToolExecutionApi, context: Context): Promise<void> {
    const root = this.#options.rootConversation();
    const selectedTools = (CodingTools.tools ?? []).filter(
      (tool) => isToolCapability(tool.name) && work.capabilities.includes(tool.name),
    );
    await api.commit(async (tx) => {
      const ledger = await tx.doc(LedgerDoc, root.id);
      if (Object.hasOwn(ledger.works, work.id)) {
        return;
      }
      if (work.taskId !== undefined && !Object.hasOwn(ledger.tasks, work.taskId)) {
        throw new TxtbxValidationError([`unknown task: ${work.taskId}`]);
      }
      const taskId = await tx.createTask(this.task, work, {
        ownership: { kind: "conversation" },
        conversationId: root.id,
        background: true,
      });
      const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
      await configure(tx, child.id, {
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
      await initializeTimeline(tx, child.id);
      const document = await tx.doc(WorkDoc, child.id);
      document.work = work;
      document.status = "running";
      const record: WorkRecord = {
        work,
        status: "running",
        parentConversationId: String(api.conversationId),
        workerConversationId: String(child.id),
        updatedAt: this.#now().toISOString(),
      };
      ledger.works[work.id] = record;
      await appendTimeline(tx, root.id, { type: "work", itemId: work.id, record });
    }, context);
  }

  async delegate(
    work: WorkerWork,
    { child, runtime, context }: PiWorkerHost,
  ): Promise<WorkerReport> {
    try {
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
        let report: WorkerReport | undefined;
        await runtime.commit(async (tx) => {
          report = parseWorkerReport(
            assistantEntryText(await tx.entry(AssistantEntry, settled.answer)),
          );
          return undefined;
        }, context);
        return report ?? failedReport("Worker report disappeared.");
      }
      const reason =
        settled.status === "unanswered" && "reason" in settled ? settled.reason : settled.status;
      return failedReport(`Worker run ended without an answer (${String(reason)}).`);
    } catch (error) {
      if (runtime.signal.aborted) {
        throw error;
      }
      return failedReport(error instanceof Error ? error.message : String(error));
    }
  }
}

async function ownedWorkerId(runtime: WorkerTaskRuntime, context: Context) {
  let childId: ConversationId | undefined;
  await runtime.commit(async (tx) => {
    childId = (await tx.scanConversations({ ownerTaskId: runtime.taskId }, 1)).items[0]?.id;
    return undefined;
  }, context);
  return childId;
}

function failedReport(summary: string): WorkerReport {
  return {
    status: "failed",
    summary,
    evidence: [],
    artifacts: [],
    uncertainties: ["The worker conversation remains in durable storage for inspection."],
  };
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
