import { randomUUID } from "node:crypto";
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import { TxtbxValidationError } from "@txtbx/core";
import { InboxItemIdSchema, InboxItemSchema } from "@txtbx/protocol";
import type { CreateInboxItemRequest, InboxItem, InboxItemStatus } from "@txtbx/protocol";
import { InboxCreationKeysDoc, LedgerDoc } from "./documents.ts";
import { appendTimeline } from "./timeline.ts";

export class InboxCreationConflictError extends Error {
  constructor() {
    super("creationKey already used with different inbox item content");
  }
}

export const INBOX_ITEM_CREATED_ENTRY = "txtbx.inbox-item-created";
export const INBOX_ITEM_CREATED_NOTICE = "New txtbx inbox item: ";

export type MainInboxDelivery = Pick<InboxItem, "title" | "body"> &
  (
    | {
        readonly type: "question" | "notice";
        readonly relatedId?: string | undefined;
        /** Sender-local tool task ID; the recipient scopes it to the project. */
        readonly creationKey: string;
        readonly result?: never;
      }
    | { readonly type: "notice"; readonly relatedId: string; readonly result: true }
  );

export interface MainInboxPort {
  /** The sending tool's invocation signal is cancelled when its runtime closes. */
  send(input: MainInboxDelivery, signal: AbortSignal | undefined): Promise<InboxItem>;
  hasResultNotice(inboxItemId: string): Promise<boolean>;
}

export type ProjectInboxCreationOptions = (
  | { readonly source: "main-tool"; readonly relatedId?: never }
  | { readonly source: "main-answer"; readonly relatedId: string }
) & { readonly signal?: AbortSignal | undefined };

type InboxDelivery =
  | {
      kind: "project";
      root: Conversation;
      input: Pick<CreateInboxItemRequest, "type" | "title" | "body">;
      creationKey?: string | undefined;
      relatedId?: string | undefined;
    }
  | { kind: "main"; root: Conversation; projectId: string; input: MainInboxDelivery };

export function projectResultCreationKey(projectId: string, inboxItemId: string): string {
  return `project-result:${projectId}:${inboxItemId}`;
}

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
    if (delivery.input.result === true) {
      if (delivery.input.type !== "notice" || delivery.input.relatedId === undefined) {
        throw new TxtbxValidationError(["A project result must be a related notice"]);
      }
      creationKey = projectResultCreationKey(delivery.projectId, delivery.input.relatedId);
    } else {
      if (
        typeof delivery.input.creationKey !== "string" ||
        delivery.input.creationKey.trim() === ""
      ) {
        throw new TxtbxValidationError(["main inbox delivery requires a nonblank creation key"]);
      }
      creationKey = `project-tool:${delivery.projectId}:${delivery.input.creationKey}`;
    }
  } else {
    creationKey = delivery.creationKey;
  }
  const relatedId = delivery.kind === "main" ? delivery.input.relatedId : delivery.relatedId;
  const parsed = InboxItemSchema.safeParse({
    id: `inbox-${randomUUID()}`,
    type,
    title: typeof title === "string" ? title.trim() : title,
    ...(body === undefined ? {} : { body }),
    ...(delivery.kind === "main" ? { projectId: delivery.projectId } : {}),
    ...(relatedId === undefined ? {} : { relatedId }),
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
    // Admit before table writes without waiting for the model. Once the
    // delivery commits, an abort must not withdraw its queued notice.
    await root.admit(tx, {
      type: "input",
      whenBusy: record.type === "instruction" || record.type === "question" ? "steer" : "followUp",
      onAbort: "keep",
      content: `${INBOX_ITEM_CREATED_NOTICE}${record.id}. Use list_inbox to read it.`,
      entry: { kind: INBOX_ITEM_CREATED_ENTRY, data: { inboxItemId: record.id } },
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

export function readInboxReference(tx: Tx, conversationId: ConversationId, relatedId: string) {
  if (!InboxItemIdSchema.safeParse(relatedId).success) {
    throw new TxtbxValidationError(["Expected an inbox ID (inbox-<uuid>) for relatedId"]);
  }
  return readInboxItem(tx, conversationId, relatedId);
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
