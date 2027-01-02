import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { ApprovalRecord, TimelineItem } from "@txtbx/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Source } from "../tests/event-source.ts";
import { emptyTimeline, updateTimeline } from "./timeline-state.ts";
import { rootSchemas, subscribeTimeline } from "./timeline-stream.ts";

const cursor = (seq: number) => ({ logId: "root", seq });
const snapshot = {
  cursor: cursor(2),
  reset: false,
  partial: null,
  ledger: EMPTY_LEDGER,
  timeline: { events: [], nextBefore: null, hasMore: false },
};
const approval: ApprovalRecord = {
  id: "approval",
  status: "pending",
  reason: "Required",
  createdAt: "today",
  invocation: {
    id: "change",
    principal: { kind: "system", id: "test" },
    capability: "change",
    arguments: {},
    requestedAt: "today",
  },
};

function open() {
  let state = emptyTimeline<TimelineItem>();
  const connection = vi.fn();
  const close = subscribeTimeline(
    "/events",
    rootSchemas,
    () => state,
    (update) => {
      state = updateTimeline(state, update);
    },
    connection,
  );
  return { close, state: () => state, connection };
}

beforeEach(() => {
  Source.connections = [];
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("timeline SSE recovery", () => {
  it.each([404, 503])("checks a closed stream for HTTP %i before retrying", async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);
    const { close, connection } = open();
    try {
      const [first] = Source.connections;
      first.readyState = Source.CLOSED;
      first.onerror?.(new Event("error"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledExactlyOnceWith("/events", {
        cache: "no-store",
        headers: { Accept: "text/event-stream" },
        signal: expect.any(AbortSignal),
      });
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(connection).toHaveBeenLastCalledWith(status === 404 ? "not-found" : "reconnecting");
      vi.advanceTimersByTime(30_000);
      expect(Source.connections).toHaveLength(status === 404 ? 1 : 2);
    } finally {
      close();
    }
  });

  it("aborts the status probe when the subscription is closed", async () => {
    const result = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(result.promise);
    vi.stubGlobal("fetch", fetch);
    const { close, connection } = open();
    const [first] = Source.connections;
    first.readyState = Source.CLOSED;
    first.onerror?.(new Event("error"));
    close();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    result.resolve(new Response(null, { status: 404 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Source.connections).toHaveLength(1);
    expect(connection).toHaveBeenCalledExactlyOnceWith("reconnecting");
  });

  it("closes on a rejected reset snapshot and asks for a fresh snapshot", () => {
    const { state, close } = open();
    try {
      const [first] = Source.connections;
      first.frame("snapshot", "root:2", snapshot);
      first.onerror?.(new Event("error"));
      vi.runOnlyPendingTimers();
      const resumed = Source.connections[1];
      expect(resumed.url).toBe("/events?since=root%3A2");
      resumed.frame("snapshot", "new:1", { ...snapshot, cursor: null, reset: true });
      expect(resumed.closed).toBe(true);
      expect(state().cursor).toEqual(cursor(2));
      vi.runOnlyPendingTimers();
      const fresh = Source.connections[2];
      expect(fresh.url).toBe("/events");
      const replacement = { logId: "new", seq: 1 };
      fresh.frame("snapshot", "new:1", { ...snapshot, cursor: replacement });
      expect(state().cursor).toEqual(replacement);
    } finally {
      close();
    }
  });

  it("backs off persistent invalid frames and only recovers after validated replay", () => {
    const { state, close, connection } = open();
    try {
      const [first] = Source.connections;
      first.frame("snapshot", "root:2", snapshot);
      first.frame("ready", "root:2", cursor(2));
      expect(connection).toHaveBeenLastCalledWith("connected");
      const event = { cursor: cursor(3), item: { type: "run.aborted", itemId: "aborted" } };
      for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
        const stream = Source.connections.at(-1)!;
        stream.frame("timeline", "root:3", { ...event, item: null });
        stream.frame("ready", "root:3", cursor(3));
        expect(connection).toHaveBeenLastCalledWith("incompatible");
        expect(state().cursor).toEqual(cursor(2));
        const length = Source.connections.length;
        vi.advanceTimersByTime(delay - 1);
        expect(Source.connections).toHaveLength(length);
        vi.advanceTimersByTime(1);
        const resumed = Source.connections.at(-1)!;
        expect(Source.connections).toHaveLength(length + 1);
        expect(resumed.url).toBe("/events?since=root%3A2");
        resumed.onopen?.(new Event("open"));
        expect(connection).toHaveBeenLastCalledWith("incompatible");
      }
      const recovered = Source.connections.at(-1)!;
      recovered.frame("timeline", "root:3", event);
      expect(connection).toHaveBeenLastCalledWith("incompatible");
      recovered.frame("ready", "root:3", cursor(3));
      expect(connection).toHaveBeenLastCalledWith("connected");
      recovered.onerror?.(new Event("error"));
      expect(connection).toHaveBeenLastCalledWith("reconnecting");
      vi.advanceTimersByTime(1000);
      expect(Source.connections.at(-1)?.url).toBe("/events?since=root%3A3");
    } finally {
      close();
    }
  });

  it("replays a rejected durable approval upsert from the last applied cursor", () => {
    const { state, close } = open();
    try {
      const [first] = Source.connections;
      first.frame("snapshot", "root:2", snapshot);
      const event = {
        cursor: cursor(4),
        item: { type: "approval", itemId: approval.id, record: approval },
      };
      first.frame("timeline", "root:4", { ...event, item: { ...event.item, record: null } });
      first.frame("timeline", "root:5", {
        cursor: cursor(5),
        item: { type: "run.aborted", itemId: "later" },
      });
      expect(first.closed).toBe(true);
      expect(state().cursor).toEqual(cursor(2));
      vi.runOnlyPendingTimers();
      const resumed = Source.connections[1];
      expect(resumed.url).toBe("/events?since=root%3A2");
      resumed.frame("timeline", "root:4", event);
      expect(state().cursor).toEqual(cursor(4));
      expect(state().approvals.get(approval.id)).toEqual(approval);
    } finally {
      close();
    }
  });
});
