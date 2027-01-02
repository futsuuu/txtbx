import { randomUUID } from "node:crypto";
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import { InboxItemSchema } from "@txtbx/protocol";
import type { CreateInboxItemRequest, InboxItem, InboxItemStatus } from "@txtbx/protocol";
import { InboxCreationKeysDoc, LedgerDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

export class InboxCreationConflictError extends Error {
  constructor() {
    super("creationKey already used with different inbox item content");
  }
}

export type MainInboxDelivery = Pick<InboxItem, "title" | "body" | "relatedId"> & {
  readonly type: "question" | "notice";
  /** Sender-local idempotency key; the recipient scopes it to the project. */
  readonly creationKey: string;
};

type InboxDelivery =
  | {
      kind: "project";
      root: Conversation;
      input: Pick<CreateInboxItemRequest, "type" | "title" | "body">;
      creationKey?: string | undefined;
    }
  | { kind: "main"; root: Conversation; projectId: string; input: MainInboxDelivery };

export async function createInboxItem(
  tx: Tx,
  delivery: InboxDelivery,
  now: Date,
): Promise<InboxItem> {
  const { root, input } = delivery;
  const { type, title, body } = input;
  const timestamp = now.toISOString();
  let creationKey: string | undefined;
  if (delivery.kind === "main") {
    if (typeof delivery.projectId !== "string") {
      throw new TxtbxValidationError(["main inbox delivery requires a project ID"]);
    }
    if (
      typeof delivery.input.creationKey !== "string" ||
      delivery.input.creationKey.trim() === ""
    ) {
      throw new TxtbxValidationError(["main inbox delivery requires a nonblank creation key"]);
    }
    creationKey = `project-tool:${delivery.projectId}:${delivery.input.creationKey}`;
  } else {
    creationKey = delivery.creationKey;
  }
  const parsed = InboxItemSchema.safeParse({
    id: `inbox-${randomUUID()}`,
    type,
    title: typeof title === "string" ? title.trim() : title,
    ...(body === undefined ? {} : { body }),
    ...(delivery.kind === "main" ? { projectId: delivery.projectId } : {}),
    ...(delivery.kind === "main" && delivery.input.relatedId !== undefined
      ? { relatedId: delivery.input.relatedId }
      : {}),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  if (!parsed.success) {
    throw new TxtbxValidationError(parsed.error.issues.map(({ message }) => message));
  }
  const record = parsed.data;
  const ledger = await tx.doc(LedgerDoc, root.id);
  const creationKeys =
    creationKey === undefined ? undefined : await tx.doc(InboxCreationKeysDoc, root.id);
  if (
    creationKey !== undefined &&
    creationKeys !== undefined &&
    Object.hasOwn(creationKeys, creationKey)
  ) {
    const existingId = creationKeys[creationKey];
    const existing =
      existingId !== undefined && Object.hasOwn(ledger.inbox, existingId)
        ? ledger.inbox[existingId]
        : undefined;
    if (existing === undefined) {
      throw new Error(`missing inbox item for creation key: ${existingId}`);
    }
    if (
      record.type !== existing.type ||
      record.title !== existing.title ||
      record.body !== existing.body ||
      record.relatedId !== existing.relatedId ||
      record.projectId !== existing.projectId
    ) {
      throw new InboxCreationConflictError();
    }
    return { ...existing };
  }
  if (delivery.kind === "project") {
    // Admit before table writes. A busy root queues the notice without waiting for its turn.
    await root.admit(tx, {
      type: "input",
      whenBusy: "followUp",
      content: `New txtbx inbox item: ${record.id}. Use list_inbox to read it.`,
      entry: { kind: "txtbx.inbox-item-created", data: { inboxItemId: record.id } },
    });
  }
  ledger.inbox[record.id] = record;
  if (creationKey !== undefined && creationKeys !== undefined) {
    creationKeys[creationKey] = record.id;
  }
  await appendTimeline(tx, root.id, { type: "inbox.item", itemId: record.id, record });
  return record;
}

export async function listInboxItems(tx: Tx, conversationId: ConversationId) {
  const { inbox } = await tx.doc(LedgerDoc, conversationId);
  return Object.values(inbox).map((item) => ({ ...item }));
}

export async function readInboxItem(tx: Tx, conversationId: ConversationId, id: string) {
  const { inbox } = await tx.doc(LedgerDoc, conversationId);
  return { ...requireInboxItem(inbox, id) };
}

function requireInboxItem(inbox: Record<string, InboxItem>, id: string): InboxItem {
  const item = Object.hasOwn(inbox, id) ? inbox[id] : undefined;
  if (item === undefined) {
    throw new TxtbxValidationError([`unknown inbox item: ${id}`]);
  }
  return item;
}

export async function updateInboxItem(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  { status, statusReason }: { status: InboxItemStatus; statusReason?: string | undefined },
  now: Date,
): Promise<InboxItem> {
  const { inbox, tasks } = await tx.doc(LedgerDoc, conversationId);
  const previous = requireInboxItem(inbox, id);
  const { statusReason: previousReason, ...item } = previous;
  if (status === item.status && statusReason === previousReason) {
    return { ...previous };
  }
  if (item.status === "done" && status !== "done") {
    throw new TxtbxValidationError([`inbox item ${id} is done and cannot be reopened`]);
  }
  const parsed = InboxItemSchema.safeParse({
    ...item,
    status,
    ...(statusReason === undefined ? {} : { statusReason }),
    updatedAt: now.toISOString(),
  });
  if (!parsed.success) {
    throw new TxtbxValidationError(parsed.error.issues.map(({ message }) => message));
  }
  if (
    status === "accepted" &&
    !Object.values(tasks).some((task) => task.inboxItemIds.includes(id))
  ) {
    throw new TxtbxValidationError([`proposal ${id} must have a linked task before acceptance`]);
  }
  const record = parsed.data;
  inbox[id] = record;
  await appendTimeline(tx, conversationId, { type: "inbox.item", itemId: id, record });
  return record;
}
