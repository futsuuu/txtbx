import { isDeepStrictEqual } from "node:util";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import type { TaskRecord, TaskStatus } from "@txtbx/protocol";
import { LedgerDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

type CreateTaskInput = {
  title: string;
  description?: string | undefined;
  requestIds?: Array<string> | undefined;
};

type UpdateTaskInput = Partial<CreateTaskInput> & {
  status?: TaskStatus | undefined;
  result?: string | undefined;
};

export async function createTaskRecord(
  tx: Tx,
  conversationId: ConversationId,
  input: CreateTaskInput,
  id: string,
  now: Date,
): Promise<TaskRecord> {
  const timestamp = now.toISOString();
  const record: TaskRecord = {
    id,
    title: normalizeTitle(input.title),
    ...(input.description === undefined ? {} : { description: input.description }),
    status: "open",
    requestIds: await validateRequestIds(tx, conversationId, input.requestIds ?? []),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await saveTask(tx, conversationId, record);
  return record;
}

export async function updateTaskRecord(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  input: UpdateTaskInput,
  now: Date,
): Promise<TaskRecord | undefined> {
  const previous = await readTask(tx, conversationId, id);
  if (previous === undefined) {
    return undefined;
  }
  const status = input.status ?? previous.status;
  if (
    (previous.status === "done" || previous.status === "cancelled") &&
    status !== previous.status
  ) {
    throw new TxtbxValidationError([
      `task ${id} is ${previous.status}; its status cannot change. Re-read the ledger with list_tasks.`,
    ]);
  }
  const title = input.title === undefined ? previous.title : normalizeTitle(input.title);
  const description = input.description ?? previous.description;
  if (status !== "done" && input.result !== undefined) {
    throw new TxtbxValidationError(["only done tasks may have a result"]);
  }
  const result = status === "done" ? (input.result ?? previous.result) : undefined;
  const requestIds =
    input.requestIds === undefined
      ? previous.requestIds
      : await validateRequestIds(tx, conversationId, input.requestIds);
  if (
    title === previous.title &&
    description === previous.description &&
    status === previous.status &&
    result === previous.result &&
    isDeepStrictEqual(requestIds, previous.requestIds)
  ) {
    return previous;
  }
  const removedRequestIds =
    input.requestIds === undefined
      ? []
      : previous.requestIds.filter((id) => !requestIds.includes(id));
  if (removedRequestIds.length > 0) {
    const { requests, tasks } = await tx.doc(LedgerDoc, conversationId);
    for (const requestId of removedRequestIds) {
      if (
        requests[requestId]?.status === "accepted" &&
        !Object.values(tasks).some((task) => task.id !== id && task.requestIds.includes(requestId))
      ) {
        throw new TxtbxValidationError([
          `request ${requestId} is accepted and must keep at least one linked task`,
        ]);
      }
    }
  }
  const updated: TaskRecord = {
    id,
    title,
    ...(description === undefined ? {} : { description }),
    status,
    requestIds,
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
  return task === undefined ? undefined : { ...task, requestIds: [...task.requestIds] };
}

export async function listTaskRecords(
  tx: Tx,
  conversationId: ConversationId,
): Promise<Array<TaskRecord>> {
  const { tasks } = await tx.doc(LedgerDoc, conversationId);
  return Object.values(tasks).map((task) => ({ ...task, requestIds: [...task.requestIds] }));
}

async function saveTask(tx: Tx, conversationId: ConversationId, record: TaskRecord) {
  const ledger = await tx.doc(LedgerDoc, conversationId);
  ledger.tasks[record.id] = record;
  await appendTimeline(tx, conversationId, { type: "task", itemId: record.id, record });
}

async function validateRequestIds(tx: Tx, conversationId: ConversationId, ids: Array<string>) {
  const requestIds = [...new Set(ids)];
  if (requestIds.length > 0) {
    const { requests } = await tx.doc(LedgerDoc, conversationId);
    for (const id of requestIds) {
      if (!Object.hasOwn(requests, id)) {
        throw new TxtbxValidationError([`unknown request: ${id}`]);
      }
    }
  }
  return requestIds;
}

function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new TxtbxValidationError(["task title must not be empty"]);
  }
  return trimmed;
}
