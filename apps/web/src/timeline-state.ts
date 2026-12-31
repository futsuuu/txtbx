import type {
  ApprovalRecord,
  PartialText,
  RequestRecord,
  RunState,
  TaskRecord,
  TextClear,
  TextDelta,
  TimelineCursor,
  TxtbxLedger,
  WorkRecord,
} from "@txtbx/protocol";

type ItemId = { readonly itemId: string };
export type Event<Item> = { readonly item: Item; readonly cursor: TimelineCursor };
export type Page<Item> = {
  readonly events: ReadonlyArray<Event<Item>>;
  readonly hasMore: boolean;
  readonly nextBefore: TimelineCursor | null;
};
export type Snapshot<Item> = {
  readonly cursor: TimelineCursor;
  readonly reset: boolean;
  readonly timeline: Page<Item>;
  readonly partial: PartialText | null;
  readonly ledger?: TxtbxLedger;
};

type Row<Item> = { readonly event: Event<Item>; readonly firstSeq: number };
export type TimelineState<Item> = {
  readonly cursor: TimelineCursor | null;
  readonly rows: ReadonlyMap<string, Row<Item>>;
  readonly partial: PartialText | null;
  readonly nextBefore: TimelineCursor | null;
  readonly generation: number;
  readonly runState: RunState | null;
  readonly approvals: ReadonlyMap<string, ApprovalRecord>;
  readonly requests: ReadonlyMap<string, RequestRecord>;
  readonly tasks: ReadonlyMap<string, TaskRecord>;
  readonly works: ReadonlyMap<string, WorkRecord>;
};

export type Update<Item> =
  | { type: "snapshot"; snapshot: Snapshot<Item> }
  | {
      type: "timeline";
      event: Event<Item>;
      approval?: ApprovalRecord;
      requestRecord?: RequestRecord;
      taskRecord?: TaskRecord;
      workRecord?: WorkRecord;
    }
  | { type: "text.delta"; delta: TextDelta }
  | { type: "text.clear"; clear: TextClear }
  | { type: "run.state"; runState: RunState }
  | { type: "disconnect" }
  | { type: "page"; page: Page<Item>; before: TimelineCursor; generation: number };

export function emptyTimeline<Item>(): TimelineState<Item> {
  return {
    cursor: null,
    rows: new Map(),
    partial: null,
    nextBefore: null,
    generation: 0,
    runState: null,
    approvals: new Map(),
    requests: new Map(),
    tasks: new Map(),
    works: new Map(),
  };
}

export function updateTimeline<Item extends ItemId>(
  state: TimelineState<Item>,
  update: Update<Item>,
): TimelineState<Item> {
  switch (update.type) {
    case "snapshot": {
      // Both fresh and reset snapshots are authoritative windows, not backfill.
      const { cursor, timeline, partial } = update.snapshot;
      return {
        cursor,
        rows: mergeRows(new Map(), timeline.events, cursor.logId),
        partial,
        nextBefore: timeline.hasMore ? timeline.nextBefore : null,
        generation: state.generation + 1,
        runState: null,
        approvals: new Map(Object.entries(update.snapshot.ledger?.approvals ?? {})),
        requests: new Map(Object.entries(update.snapshot.ledger?.requests ?? {})),
        tasks: new Map(Object.entries(update.snapshot.ledger?.tasks ?? {})),
        works: new Map(Object.entries(update.snapshot.ledger?.works ?? {})),
      };
    }
    case "timeline": {
      const { event, approval, requestRecord, taskRecord, workRecord } = update;
      if (event.cursor.logId !== state.cursor?.logId || event.cursor.seq <= state.cursor.seq) {
        return state;
      }
      return {
        ...state,
        cursor: event.cursor,
        rows: mergeRows(state.rows, [event], event.cursor.logId),
        approvals:
          approval === undefined
            ? state.approvals
            : new Map(state.approvals).set(approval.id, approval),
        requests:
          requestRecord === undefined
            ? state.requests
            : new Map(state.requests).set(requestRecord.id, requestRecord),
        tasks:
          taskRecord === undefined
            ? state.tasks
            : new Map(state.tasks).set(taskRecord.id, taskRecord),
        works:
          workRecord === undefined
            ? state.works
            : new Map(state.works).set(workRecord.work.id, workRecord),
        partial: state.partial?.itemId === event.item.itemId ? null : state.partial,
      };
    }
    case "text.delta": {
      if (state.cursor === null) {
        return state;
      }
      const { itemId, offset, delta } = update.delta;
      const previous = state.partial?.itemId === itemId ? state.partial.text : "";
      if (offset > previous.length) {
        return state;
      }
      return { ...state, partial: { itemId, text: previous.slice(0, offset) + delta } };
    }
    case "text.clear":
      return update.clear.itemId === state.partial?.itemId ? { ...state, partial: null } : state;
    case "run.state":
      return { ...state, runState: update.runState };
    case "disconnect":
      // Transient frames have no SSE ID and are re-sent by the next connection.
      return { ...state, partial: null, runState: null };
    case "page": {
      const { page, before } = update;
      if (
        update.generation !== state.generation ||
        before.logId !== state.nextBefore?.logId ||
        before.seq !== state.nextBefore.seq
      ) {
        return state;
      }
      return {
        ...state,
        rows: mergeRows(state.rows, page.events, before.logId),
        nextBefore: page.hasMore ? page.nextBefore : null,
      };
    }
  }
}

export function orderedItems<Item>(rows: TimelineState<Item>["rows"]): Array<Item> {
  return [...rows.values()].sort((a, b) => a.firstSeq - b.firstSeq).map(({ event }) => event.item);
}

export function isRunning(run: RunState | null): boolean {
  return run !== null && (run.active || run.queued > 0);
}

function mergeRows<Item extends ItemId>(
  previous: TimelineState<Item>["rows"],
  events: ReadonlyArray<Event<Item>>,
  logId: string,
): TimelineState<Item>["rows"] {
  const rows = new Map(previous);
  for (const event of events) {
    if (event.cursor.logId !== logId) {
      continue;
    }
    const { itemId } = event.item;
    const row = rows.get(itemId);
    if (row === undefined) {
      rows.set(itemId, { event, firstSeq: event.cursor.seq });
    } else if (event.cursor.seq > row.event.cursor.seq) {
      rows.set(itemId, { event, firstSeq: row.firstSeq });
    } else if (event.cursor.seq < row.firstSeq) {
      rows.set(itemId, { ...row, firstSeq: event.cursor.seq });
    }
  }
  return rows;
}
