import { randomUUID } from "node:crypto";
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import { InboxItemSchema, InboxItemTypeSchema } from "@txtbx/protocol";
import type { CreateInboxItemRequest, InboxItem, InboxItemStatus } from "@txtbx/protocol";
import { InboxCreationKeysDoc, LedgerDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

export class InboxCreationConflictError extends Error {
  constructor() {
    super("creationKey already used with a different type, title, or body");
  }
}

export async function createInboxItem(
  tx: Tx,
  root: Conversation,
  input: Pick<CreateInboxItemRequest, "type" | "title" | "body">,
  now: Date,
  creationKey?: string,
): Promise<InboxItem> {
  const title = input.title.trim();
  const { type, body } = input;
  if (!InboxItemTypeSchema.safeParse(type).success) {
    throw new TxtbxValidationError(["unsupported inbox item type"]);
  }
  if (title.length === 0) {
    throw new TxtbxValidationError(["inbox item title must not be empty"]);
  }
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
    if (type !== existing.type || title !== existing.title || body !== existing.body) {
      throw new InboxCreationConflictError();
    }
    return { ...existing };
  }
  const timestamp = now.toISOString();
  const record: InboxItem = {
    id: `inbox-${randomUUID()}`,
    type,
    title,
    ...(body === undefined ? {} : { body }),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  // Admit before table writes. A busy root queues the notice without waiting for its turn.
  await root.admit(tx, {
    type: "input",
    whenBusy: "followUp",
    content: `New txtbx inbox item: ${record.id}. Use list_inbox to read it.`,
    entry: { kind: "txtbx.inbox-item-created", data: { inboxItemId: record.id } },
  });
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

export async function updateInboxItem(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  { status, statusReason }: { status: InboxItemStatus; statusReason?: string | undefined },
  now: Date,
): Promise<InboxItem> {
  const { inbox, tasks } = await tx.doc(LedgerDoc, conversationId);
  const previous = Object.hasOwn(inbox, id) ? inbox[id] : undefined;
  if (previous === undefined) {
    throw new TxtbxValidationError([`unknown inbox item: ${id}`]);
  }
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
