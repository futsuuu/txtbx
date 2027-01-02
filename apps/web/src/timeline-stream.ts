import {
  RunStateSchema,
  safeParseWire,
  TextClearSchema,
  TextDeltaSchema,
  TimelineCursorSchema,
  TimelineEventSchema,
  TimelinePageSchema,
  TimelineSnapshotSchema,
  WorkerTimelineEventSchema,
  WorkerTimelinePageSchema,
  WorkerTimelineSnapshotSchema,
} from "@txtbx/protocol";
import type {
  ApprovalRecord,
  RequestRecord,
  TaskRecord,
  TimelineCursor,
  TimelineItem,
  WorkRecord,
} from "@txtbx/protocol";
import { createMemo, createSignal, onSettled } from "solid-js";
import type { ZodType } from "zod/v4";
import { errorMessage, readResponse } from "./api.ts";
import { emptyTimeline, orderedItems, updateTimeline } from "./timeline-state.ts";
import type { Event, Page, Snapshot, TimelineState, Update } from "./timeline-state.ts";

export const mainSchemas = {
  snapshot: TimelineSnapshotSchema,
  event: TimelineEventSchema,
  root: true,
};
export const rootSchemas = {
  ...mainSchemas,
  page: TimelinePageSchema,
  approval: (item: TimelineItem) => (item.type === "approval" ? item.record : undefined),
  requestRecord: (item: TimelineItem) => (item.type === "request" ? item.record : undefined),
  taskRecord: (item: TimelineItem) => (item.type === "task" ? item.record : undefined),
  workRecord: (item: TimelineItem) => (item.type === "work" ? item.record : undefined),
};
export const workerSchemas = {
  snapshot: WorkerTimelineSnapshotSchema,
  event: WorkerTimelineEventSchema,
  page: WorkerTimelinePageSchema,
};

type StreamSchemas<Item> = {
  snapshot: ZodType<Snapshot<Item>>;
  event: ZodType<Event<Item>>;
  page?: ZodType<Page<Item>>;
  approval?: (item: Item) => ApprovalRecord | undefined;
  requestRecord?: (item: Item) => RequestRecord | undefined;
  taskRecord?: (item: Item) => TaskRecord | undefined;
  workRecord?: (item: Item) => WorkRecord | undefined;
  root?: boolean;
};

export function useTimeline<Item extends { readonly itemId: string }>(
  path: string,
  schemas: StreamSchemas<Item>,
) {
  const [state, setState] = createSignal(emptyTimeline<Item>());
  const rows = createMemo(() => state().rows);
  const items = createMemo(() => orderedItems(rows()));
  const [connection, setConnection] = createSignal<ConnectionState>("connecting");
  const connected = () => connection() === "connected";
  const [loading, setLoading] = createSignal(false);
  const [pageError, setPageError] = createSignal("");
  const lifetime = new AbortController();

  onSettled(() => {
    const close = subscribeTimeline(
      `/api${path}/events`,
      schemas,
      state,
      (update) => {
        if (update.type === "snapshot") {
          setPageError("");
        }
        setState((current) => updateTimeline(current, update));
      },
      setConnection,
    );
    return () => {
      close();
      lifetime.abort();
    };
  });

  async function loadMore() {
    const { nextBefore: before, generation } = state();
    if (schemas.page === undefined || before === null || loading()) {
      return;
    }
    setLoading(true);
    setPageError("");
    try {
      const query = new URLSearchParams({ before: encodeCursor(before) });
      const response = await fetch(`/api${path}/timeline?${query}`, { signal: lifetime.signal });
      const page = await readResponse(response, schemas.page);
      setState((current) => updateTimeline(current, { type: "page", page, before, generation }));
    } catch (error) {
      if (!lifetime.signal.aborted && generation === state().generation) {
        setPageError(errorMessage(error));
      }
    } finally {
      if (!lifetime.signal.aborted) {
        setLoading(false);
      }
    }
  }

  const canLoadMore = () => schemas.page !== undefined && state().nextBefore !== null;
  return { state, items, connected, connection, loading, pageError, canLoadMore, loadMore };
}

export type TimelineFeed<Item extends { readonly itemId: string }> = ReturnType<
  typeof useTimeline<Item>
>;

function encodeCursor(cursor: TimelineCursor): string {
  return `${cursor.logId}:${cursor.seq}`;
}

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "incompatible"
  | "not-found";

export function subscribeTimeline<Item extends { readonly itemId: string }>(
  url: string,
  schemas: StreamSchemas<Item>,
  state: () => TimelineState<Item>,
  apply: (update: Update<Item>) => void,
  setConnection: (status: ConnectionState) => void,
): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let probe: AbortController | undefined;
  let nextDelay = 1000;
  let incompatible = false;
  let stopped = false;
  let source = connect(null);
  return () => {
    stopped = true;
    clearTimeout(retry);
    probe?.abort();
    source.close();
  };

  function connect(since: TimelineCursor | null): EventSource {
    const query = since === null ? "" : `?${new URLSearchParams({ since: encodeCursor(since) })}`;
    const stream = new EventSource(`${url}${query}`);
    let closed = false;
    let applied = since;
    stream.onerror = () => {
      void reconnect(applied, stream.readyState === EventSource.CLOSED ? "closed" : "disconnect");
    };
    listen("ready", TimelineCursorSchema, (cursor) => {
      if (cursor.logId !== applied?.logId || cursor.seq !== applied.seq) {
        return false;
      }
      nextDelay = 1000;
      incompatible = false;
      setConnection("connected");
      return true;
    });
    listen("snapshot", schemas.snapshot, (snapshot, id) => {
      if (
        id !== encodeCursor(snapshot.cursor) ||
        snapshot.timeline.events.some(
          ({ cursor }) =>
            cursor.logId !== snapshot.cursor.logId || cursor.seq > snapshot.cursor.seq,
        )
      ) {
        return false;
      }
      apply({ type: "snapshot", snapshot });
      applied = snapshot.cursor;
      return true;
    });
    listen("timeline", schemas.event, (event, id) => {
      if (applied?.logId !== event.cursor.logId || id !== encodeCursor(event.cursor)) {
        return false;
      }
      if (event.cursor.seq > applied.seq) {
        const approval = schemas.approval?.(event.item);
        const requestRecord = schemas.requestRecord?.(event.item);
        const taskRecord = schemas.taskRecord?.(event.item);
        const workRecord = schemas.workRecord?.(event.item);
        apply({
          type: "timeline",
          event,
          ...(approval === undefined ? {} : { approval }),
          ...(requestRecord === undefined ? {} : { requestRecord }),
          ...(taskRecord === undefined ? {} : { taskRecord }),
          ...(workRecord === undefined ? {} : { workRecord }),
        });
        applied = event.cursor;
      }
      return true;
    });
    listen("text.delta", TextDeltaSchema, (delta) => {
      const { partial } = state();
      const length = partial?.itemId === delta.itemId ? partial.text.length : 0;
      if (applied === null || delta.offset > length) {
        return false;
      }
      apply({ type: "text.delta", delta });
      return true;
    });
    listen("text.clear", TextClearSchema, (clear) => {
      if (applied === null) {
        return false;
      }
      apply({ type: "text.clear", clear });
      return true;
    });
    if (schemas.root) {
      listen("run.state", RunStateSchema, (runState) => {
        if (applied === null) {
          return false;
        }
        apply({ type: "run.state", runState });
        return true;
      });
    }
    return stream;

    async function reconnect(
      cursor: TimelineCursor | null,
      reason: "closed" | "disconnect" | "invalid",
    ) {
      if (closed || stopped) {
        return;
      }
      closed = true;
      // EventSource updates its internal ID before dispatch. Never use its
      // automatic retry, even on a socket error after a rejected frame.
      stream.close();
      incompatible ||= reason === "invalid";
      setConnection(incompatible ? "incompatible" : "reconnecting");
      apply({ type: "disconnect" });
      if (reason === "closed") {
        // A terminal EventSource error hides its HTTP status. Check the same URL
        // and close the probe after headers so it cannot keep a second feed open.
        const controller = (probe = new AbortController());
        try {
          const response = await fetch(stream.url, {
            cache: "no-store",
            headers: { Accept: "text/event-stream" },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
          });
          if (!stopped && response.status === 404) {
            setConnection("not-found");
            return;
          }
        } catch {
          // A failed probe is not proof that the timeline is missing.
        } finally {
          controller.abort();
          probe = undefined;
        }
      }
      if (stopped) {
        return;
      }
      retry = setTimeout(() => {
        source = connect(cursor);
      }, nextDelay);
      nextDelay = Math.min(nextDelay * 2, 30_000);
    }

    function listen<T>(
      name: string,
      schema: ZodType<T>,
      receive: (data: T, id: string) => boolean,
    ) {
      stream.addEventListener(name, (event: MessageEvent<string>) => {
        if (closed || stopped) {
          return;
        }
        let data: unknown;
        try {
          data = JSON.parse(event.data);
        } catch {
          // Invalid JSON is handled like any other invalid payload.
        }
        const parsed = safeParseWire(schema, data);
        if (!parsed.success || !receive(parsed.data, event.lastEventId)) {
          console.error(`[txtbx] Resyncing after invalid ${name} frame`);
          void reconnect(name === "snapshot" ? null : applied, "invalid");
        }
      });
    }
  }
}
