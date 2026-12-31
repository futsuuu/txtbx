import { randomUUID } from "node:crypto";
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import type { CreateRequestRequest, RequestRecord, RequestStatus } from "@txtbx/protocol";
import { LedgerDoc, RequestCreationKeysDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

export class RequestCreationConflictError extends Error {
  constructor() {
    super("requestId already used with a different title or description");
  }
}

export async function admitRequest(
  tx: Tx,
  root: Conversation,
  input: Pick<CreateRequestRequest, "title" | "description">,
  now: Date,
  creationKey?: string,
): Promise<RequestRecord> {
  const title = input.title.trim();
  const { description } = input;
  if (title.length === 0) {
    throw new TxtbxValidationError(["request title must not be empty"]);
  }
  const ledger = await tx.doc(LedgerDoc, root.id);
  const creationKeys =
    creationKey === undefined ? undefined : await tx.doc(RequestCreationKeysDoc, root.id);
  const existingId = creationKey === undefined ? undefined : creationKeys?.[creationKey];
  if (existingId !== undefined) {
    const existing = ledger.requests[existingId];
    if (existing === undefined) {
      throw new Error(`missing request for creation key: ${existingId}`);
    }
    if (title !== existing.title || description !== existing.description) {
      throw new RequestCreationConflictError();
    }
    return { ...existing };
  }
  const timestamp = now.toISOString();
  const record: RequestRecord = {
    id: `request-${randomUUID()}`,
    title,
    ...(description === undefined ? {} : { description }),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  // Admit before table writes. A busy root queues the notice without waiting for its turn.
  await root.admit(tx, {
    type: "input",
    whenBusy: "followUp",
    content: `New txtbx request: ${record.id}. Use list_requests to read it.`,
    entry: { kind: "txtbx.request-created", data: { requestId: record.id } },
  });
  ledger.requests[record.id] = record;
  if (creationKey !== undefined && creationKeys !== undefined) {
    creationKeys[creationKey] = record.id;
  }
  await appendTimeline(tx, root.id, { type: "request", itemId: record.id, record });
  return record;
}

export async function listRequestRecords(tx: Tx, conversationId: ConversationId) {
  const { requests } = await tx.doc(LedgerDoc, conversationId);
  return Object.values(requests).map((request) => ({ ...request }));
}

export async function updateRequestRecord(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  { status, statusReason }: { status: RequestStatus; statusReason?: string | undefined },
  now: Date,
): Promise<RequestRecord> {
  const { requests, tasks } = await tx.doc(LedgerDoc, conversationId);
  const previous = Object.hasOwn(requests, id) ? requests[id] : undefined;
  if (previous === undefined) {
    throw new TxtbxValidationError([`unknown request: ${id}`]);
  }
  if (status === "accepted" && !Object.values(tasks).some((task) => task.requestIds.includes(id))) {
    throw new TxtbxValidationError([`request ${id} must have a linked task before acceptance`]);
  }
  if (status === previous.status && statusReason === previous.statusReason) {
    return { ...previous };
  }
  const record: RequestRecord = {
    id,
    title: previous.title,
    ...(previous.description === undefined ? {} : { description: previous.description }),
    status,
    ...(statusReason === undefined ? {} : { statusReason }),
    createdAt: previous.createdAt,
    updatedAt: now.toISOString(),
  };
  requests[id] = record;
  await appendTimeline(tx, conversationId, { type: "request", itemId: id, record });
  return record;
}
