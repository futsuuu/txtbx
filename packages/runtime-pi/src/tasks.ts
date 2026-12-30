import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import type { CreateTaskRequest, TaskRecord, UpdateTaskRequest } from "@txtbx/protocol";
import { LedgerDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

export function createTaskRecord(input: CreateTaskRequest, id: string, now: Date): TaskRecord {
  const timestamp = now.toISOString();
  return {
    id,
    title: normalizeTitle(input.title),
    ...(input.description === undefined ? {} : { description: input.description }),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export async function updateTaskRecord(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  input: UpdateTaskRequest,
  now: Date,
  source: "user" | "orchestrator",
): Promise<TaskRecord | undefined> {
  const previous = await readTask(tx, conversationId, id);
  if (previous === undefined) {
    return undefined;
  }
  const status = input.status ?? previous.status;
  if (
    source === "orchestrator" &&
    (previous.status === "done" || previous.status === "cancelled") &&
    status !== previous.status
  ) {
    throw new TxtbxValidationError([
      `task ${id} is ${previous.status}; only the user can change its status. Re-read the ledger with list_tasks.`,
    ]);
  }
  const title = input.title === undefined ? previous.title : normalizeTitle(input.title);
  const description = input.description ?? previous.description;
  if (status !== "done" && input.result !== undefined) {
    throw new TxtbxValidationError(["only done tasks may have a result"]);
  }
  const result = status === "done" ? (input.result ?? previous.result) : undefined;
  if (
    title === previous.title &&
    description === previous.description &&
    status === previous.status &&
    result === previous.result
  ) {
    return previous;
  }
  const updated: TaskRecord = {
    id,
    title,
    ...(description === undefined ? {} : { description }),
    status,
    createdAt: previous.createdAt,
    updatedAt: now.toISOString(),
    ...(result === undefined ? {} : { result }),
  };
  await saveTask(tx, conversationId, updated);
  return updated;
}

export async function readTask(tx: Tx, conversationId: ConversationId, id: string) {
  const { tasks } = await tx.doc(LedgerDoc, conversationId);
  const task = Object.hasOwn(tasks, id) ? tasks[id] : undefined;
  return task === undefined ? undefined : { ...task };
}

export async function listTaskRecords(
  tx: Tx,
  conversationId: ConversationId,
): Promise<Array<TaskRecord>> {
  const { tasks } = await tx.doc(LedgerDoc, conversationId);
  return Object.values(tasks).map((task) => ({ ...task }));
}

export async function saveTask(tx: Tx, conversationId: ConversationId, record: TaskRecord) {
  const ledger = await tx.doc(LedgerDoc, conversationId);
  ledger.tasks[record.id] = record;
  await appendTimeline(tx, conversationId, { type: "task", itemId: record.id, record });
}

function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new TxtbxValidationError(["task title must not be empty"]);
  }
  return trimmed;
}
