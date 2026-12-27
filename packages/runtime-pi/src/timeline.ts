import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  defineDoc,
  defineEntry,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import type {
  CommitChange,
  CommitObservation,
  Conversation,
  ConversationId,
  EntryId,
  EntryQuery,
  EntryRecord,
  Harness,
  LiveState,
  Tx,
} from "@earendil-works/pi-durable";
import { toJsonValue } from "@txtbx/core";
import type {
  CapabilityInvocation,
  CapabilityResult,
  JsonObject,
  PartialText,
  TimelineCursor,
  TimelineEvent as RootTimelineEvent,
  TimelineItem,
  TimelinePage as RootTimelinePage,
  TimelineSnapshot,
  TxtbxLedger,
  WorkerTimelineItem,
} from "@txtbx/protocol";
import { LedgerDoc } from "./documents.ts";

const context = BACKGROUND_CONTEXT;
const PAGE_SIZE = 50;
const TimelineEntry = defineEntry<TimelineItem>("txtbx.timeline");
const TimelineIdentity = defineDoc<{ logId: string }>({
  kind: "txtbx.timeline-identity",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ logId: "" }),
  checkpointWhen: () => true,
});

// Share the runtime's paging and subscription logic across the two concrete wire schemas.
type TimelineEvent<Item> = Omit<RootTimelineEvent, "item"> & { readonly item: Item };
type TimelinePage<Item> = Omit<RootTimelinePage, "events"> & {
  readonly events: ReadonlyArray<TimelineEvent<Item>>;
};
type StreamSnapshot<Item> = Omit<TimelineSnapshot, "timeline" | "ledger"> & {
  readonly timeline: TimelinePage<Item>;
};

type TimelineSubscription<Item, Scope> = {
  readonly cursor: TimelineCursor;
  readonly snapshot?: StreamSnapshot<Item> & Scope;
  readonly close: () => void;
};

export interface TimelineLog<Item, Scope> {
  page(before?: TimelineCursor): Promise<TimelinePage<Item> | undefined>;
  subscribe(
    resume: TimelineCursor | null | undefined,
    changed: () => void,
    ended: () => void,
  ): Promise<TimelineSubscription<Item, Scope>>;
  readAfter(cursor: TimelineCursor): Promise<ReadonlyArray<TimelineEvent<Item>>>;
  currentPartial(): PartialText | null;
}

type ReadPartial = (conversationId: ConversationId) => PartialText | null;

/** Follow writes from this process, never the initial value of the recovery document. */
export function trackPartials(harness: Harness): ReadPartial {
  const partials = new Map<ConversationId, PartialText>();
  harness.observeCommits({
    advance({ changes }) {
      for (const change of changes) {
        if (!isLiveChange(change)) {
          continue;
        }
        const { conversationId } = change;
        if (change.kind === "retire") {
          partials.delete(conversationId);
          continue;
        }
        const previous = partials.get(conversationId);
        const next = projectPartial(change.value);
        if (next === null) {
          partials.delete(conversationId);
        } else if (
          previous?.itemId === next.itemId ||
          change.ops.some(
            ([op, path]) =>
              op !== "r" &&
              path[0] === "generation" &&
              (path.length === 1 || path[1] === "message"),
          )
        ) {
          // Only a generation write may introduce a partial. An unrelated write
          // or an opaque replacement can include recovered text in its full value.
          partials.set(conversationId, next);
        } else {
          partials.delete(conversationId);
        }
      }
    },
    end: () => partials.clear(),
  });
  return (conversationId) => partials.get(conversationId) ?? null;
}

function isLiveChange(change: CommitChange): change is Extract<
  CommitChange,
  { type: "document" }
> & {
  conversationId: ConversationId;
} {
  return (
    change.type === "document" &&
    change.conversationId !== undefined &&
    change.record.kind === LiveDoc.definition.kind
  );
}

export async function openTimeline(harness: Harness, root: Conversation, readPartial: ReadPartial) {
  const logId = await root.commit((tx) => initializeTimeline(tx, root.id), context);
  return createTimeline(
    harness,
    root,
    root.id,
    logId,
    readPartial,
    projectCoordinatorItem,
    async (tx) => {
      // Detach the immutable wire value from the transaction's draft.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const ledger = copyJson(await tx.doc(LedgerDoc, root.id)) as TxtbxLedger;
      return { ledger };
    },
  );
}

export async function openWorkerTimeline(
  harness: Harness,
  root: Conversation,
  assignmentId: string,
  readPartial: ReadPartial,
) {
  const ledger = await harness.snapshot(LedgerDoc, root.id, context);
  const childId =
    ledger && Object.hasOwn(ledger.assignments, assignmentId)
      ? ledger.assignments[assignmentId]?.workerConversationId
      : undefined;
  if (childId === undefined) {
    return undefined;
  }
  // Only the provider writes this ledger field, from a real child conversation ID.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const conversationId = Number(childId) as ConversationId;
  const identity = await harness.snapshot(TimelineIdentity, conversationId, context);
  if (identity === undefined || identity.logId === "") {
    throw new Error(`worker timeline missing for ${assignmentId}`);
  }
  return createTimeline(
    harness,
    root,
    conversationId,
    identity.logId,
    readPartial,
    projectWorkerItem,
    () => ({
      assignmentId,
    }),
  );
}

export async function initializeTimeline(tx: Tx, conversationId: ConversationId): Promise<string> {
  const identity = await tx.doc(TimelineIdentity, conversationId);
  if (identity.logId === "") {
    identity.logId = randomUUID();
  }
  return identity.logId;
}

/** Domain upserts are display-only entries; transcripts reuse the original durable messages. */
function createTimeline<Item extends { type: string }, Scope>(
  harness: Harness,
  root: Conversation,
  conversationId: ConversationId,
  logId: string,
  readPartial: ReadPartial,
  projectItem: (entry: EntryRecord) => Item | undefined,
  readScope: (tx: Tx) => Scope | Promise<Scope>,
): TimelineLog<Item, Scope> {
  return {
    page(before) {
      return root.commit(async (tx) => {
        if (before !== undefined && !(await validCursor(tx, before))) {
          return undefined;
        }
        return readPage(tx, before);
      }, context);
    },

    async subscribe(resume, changed, ended) {
      let observation: CommitObservation | undefined;
      const close = () => observation?.detach();
      try {
        const initial = await root.commit(async (tx) => {
          const initial = await readInitial(tx, resume);
          // Attach on the same Session line as the read. Notifications are hints;
          // delivery reads the durable log, not a queue of observer payloads.
          observation = follow(changed, ended);
          return initial;
        }, context);
        return { ...initial, close };
      } catch (error) {
        close();
        throw error;
      }
    },

    currentPartial() {
      return readPartial(conversationId);
    },

    readAfter(cursor) {
      return root.commit((tx) => scan(tx, "ascending", cursor.seq, PAGE_SIZE), context);
    },
  };

  function follow(changed: () => void, ended: () => void) {
    return harness.observeCommits({
      advance({ changes }) {
        if (
          changes.some((change) =>
            change.type === "entry"
              ? change.value.conversationId === conversationId && isTimelineKind(change.value)
              : change.type === "document" &&
                change.conversationId === conversationId &&
                (isLiveChange(change) ||
                  (conversationId === root.id && change.record.kind === InboxDoc.definition.kind)),
          )
        ) {
          changed();
        }
      },
      end: ended,
    });
  }

  async function readInitial(tx: Tx, resume: TimelineCursor | null | undefined) {
    if (resume !== undefined && resume !== null && (await validCursor(tx, resume))) {
      return { cursor: resume };
    }
    const timeline = await readPage(tx);
    const cursor = timeline.events.at(-1)?.cursor ?? { logId, seq: 0 };
    const scope = await readScope(tx);
    return {
      cursor,
      snapshot: {
        ...scope,
        timeline,
        cursor,
        reset: resume !== undefined,
        partial: readPartial(conversationId),
      },
    };
  }

  async function readPage(tx: Tx, before?: TimelineCursor): Promise<TimelinePage<Item>> {
    const events = await scan(tx, "descending", before?.seq, PAGE_SIZE + 1);
    const hasMore = events.length > PAGE_SIZE;
    if (hasMore) {
      events.length = PAGE_SIZE;
      // Prefer to start at a prompt; a long turn without one in range must split.
      const boundary = events.findLastIndex(
        ({ item }) => item.type === "user.prompt" || item.type === "worker.prompt",
      );
      if (boundary !== -1) {
        events.length = boundary + 1;
      }
    }
    const nextBefore = hasMore ? (events.at(-1)?.cursor ?? null) : null;
    return { events: events.reverse(), hasMore, nextBefore };
  }

  async function validCursor(tx: Tx, cursor: TimelineCursor): Promise<boolean> {
    if (cursor.logId !== logId || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0) {
      return false;
    }
    if (cursor.seq === 0) {
      return true;
    }
    const entry = await tx.entry(entryId(cursor.seq));
    return entry?.conversationId === conversationId && projectItem(entry) !== undefined;
  }

  async function scan(
    tx: Tx,
    order: NonNullable<EntryQuery["order"]>,
    exclusive: number | undefined,
    limit: number,
  ): Promise<Array<TimelineEvent<Item>>> {
    const query: EntryQuery = {
      conversationId,
      order,
      ...(exclusive === undefined
        ? {}
        : order === "ascending"
          ? { minEntryId: entryId(exclusive + 1) }
          : { maxEntryId: entryId(exclusive - 1) }),
    };
    if (exclusive === 0 && order === "descending") {
      return [];
    }
    const events: Array<TimelineEvent<Item>> = [];
    let cursor;
    do {
      const page = await tx.scanEntries(query, limit, cursor);
      for (const entry of page.items) {
        const item = projectItem(entry);
        if (item !== undefined) {
          events.push({ cursor: { logId, seq: entry.id }, item });
          if (events.length === limit) {
            return events;
          }
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return events;
  }
}

export async function appendTimeline(tx: Tx, conversationId: ConversationId, item: TimelineItem) {
  await tx.appendEntry(TimelineEntry, conversationId, { data: item });
}

export function invocationResultItem(
  invocation: CapabilityInvocation,
  result: CapabilityResult,
): TimelineItem {
  return {
    itemId: `invocation-${invocation.id}`,
    type: "invocation.result",
    capability: invocation.capability,
    // Query values can be the whole ledger; the timeline only needs the outcome.
    result:
      result.status === "completed"
        ? { status: "completed", invocationId: result.invocationId }
        : result,
  };
}

function projectPartial(live: Readonly<LiveState>): PartialText | null {
  const taskId = live?.run?.taskId;
  const message = live?.generation?.message;
  if (taskId === undefined || message === undefined) {
    return null;
  }
  const text = extractText(message.content);
  return text === "" ? null : { itemId: generationItemId(taskId), text };
}

function isTimelineKind(entry: EntryRecord): boolean {
  return (
    entry.kind === UserEntry.kind ||
    entry.kind === AssistantEntry.kind ||
    entry.kind === ToolResultEntry.kind ||
    entry.kind === TimelineEntry.kind
  );
}

function projectCoordinatorItem(entry: EntryRecord): TimelineItem | undefined {
  if (TimelineEntry.is(entry)) {
    return entry.data;
  }
  const message = entry.model?.[0];
  if (entry.kind === UserEntry.kind && message?.role === "user") {
    return {
      itemId: `message-${entry.id}`,
      type: "user.prompt",
      text: extractText(message.content),
    };
  }
  if (
    entry.kind === AssistantEntry.kind &&
    message?.role === "assistant" &&
    message.stopReason !== "aborted" &&
    message.stopReason !== "error"
  ) {
    const text = extractText(message.content);
    if (text.trim() !== "") {
      return { itemId: assistantItemId(entry), type: "coordinator.message", text };
    }
  }
  return undefined;
}

function projectWorkerItem(entry: EntryRecord): WorkerTimelineItem | undefined {
  const message = entry.model?.[0];
  const itemId = `message-${entry.id}`;
  if (entry.kind === UserEntry.kind && message?.role === "user") {
    return { itemId, type: "worker.prompt", text: extractText(message.content) };
  }
  if (entry.kind === AssistantEntry.kind && message?.role === "assistant") {
    const outcome =
      message.stopReason === "aborted" || message.stopReason === "error"
        ? message.stopReason
        : "completed";
    return {
      itemId: outcome === "completed" ? assistantItemId(entry) : itemId,
      type: "worker.message",
      text: extractText(message.content),
      outcome,
      toolCalls: message.content.flatMap((block) =>
        block.type === "toolCall"
          ? [
              {
                callId: block.id,
                name: block.name,
                // Pi's tool arguments are a JSON object.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                arguments: toJsonValue(block.arguments) as JsonObject,
              },
            ]
          : [],
      ),
    };
  }
  if (entry.kind === ToolResultEntry.kind && message?.role === "toolResult") {
    return {
      itemId,
      type: "worker.tool.result",
      callId: message.toolCallId,
      name: message.toolName,
      text: extractText(message.content),
      isError: message.isError,
    };
  }
  return undefined;
}

function assistantItemId(entry: EntryRecord): string {
  return entry.byTaskId === undefined ? `message-${entry.id}` : generationItemId(entry.byTaskId);
}

function generationItemId(taskId: number): string {
  // Pi hands each successful generation round to a new task. Failed attempts may reuse its ID.
  return `generation-${taskId}`;
}

function extractText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  return typeof content === "string"
    ? content
    : content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

function entryId(seq: number): EntryId {
  // The wire sequence is Pi Durable's numeric entry ID, with gaps allowed.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return seq as EntryId;
}
