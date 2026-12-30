import type { TimelineItem } from "@txtbx/protocol";
import { describe, expect, it } from "vite-plus/test";
import { emptyTimeline, isRunning, orderedItems, updateTimeline } from "./timeline-state.ts";
import type { Event, Page, Snapshot } from "./timeline-state.ts";

const cursor = (seq: number, logId = "root") => ({ logId, seq });
const message = (
  seq: number,
  itemId: string,
  text: string,
  logId = "root",
): Event<TimelineItem> => ({
  cursor: cursor(seq, logId),
  item: { type: "orchestrator.message", itemId, text },
});
const page = (events: Page<TimelineItem>["events"], hasMore = false): Page<TimelineItem> => ({
  events,
  hasMore,
  nextBefore: hasMore ? (events[0]?.cursor ?? null) : null,
});
const initial = (
  events: Page<TimelineItem>["events"] = [],
  extra: Partial<Snapshot<TimelineItem>> = {},
) =>
  updateTimeline(emptyTimeline<TimelineItem>(), {
    type: "snapshot",
    snapshot: {
      cursor: events.at(-1)?.cursor ?? cursor(0),
      reset: false,
      partial: null,
      timeline: page(events),
      ...extra,
    },
  });

describe("timeline state", () => {
  it("takes snapshots as authoritative windows, for both fresh and reset frames", () => {
    const old = message(4, "old", "old");
    const partial = { itemId: "live", text: "first chunk" };
    const state = initial([old], { partial, timeline: page([old], true) });
    expect(state.partial).toEqual(partial);
    expect(state.nextBefore).toEqual(old.cursor);

    for (const reset of [false, true]) {
      const replacement = message(2, "new", "new", "replacement");
      const next = updateTimeline(state, {
        type: "snapshot",
        snapshot: {
          reset,
          cursor: replacement.cursor,
          partial: null,
          timeline: page([replacement]),
        },
      });
      expect(next.cursor).toEqual(replacement.cursor);
      expect(next.nextBefore).toBeNull();
      expect(next.partial).toBeNull();
      expect(orderedItems(next.rows)).toEqual([replacement.item]);
    }
  });

  it("upserts in place by item ID and ignores replayed and foreign durable events", () => {
    const old = message(1, "changed", "old");
    const other = message(2, "other", "other");
    const latest = message(3, "changed", "latest");
    const state = updateTimeline(initial([old, other]), { type: "timeline", event: latest });
    expect(orderedItems(state.rows)).toEqual([latest.item, other.item]);
    expect(updateTimeline(state, { type: "timeline", event: old })).toBe(state);
    expect(
      updateTimeline(state, { type: "timeline", event: message(4, "foreign", "x", "worker") }),
    ).toBe(state);
  });

  it("applies UTF-16 replacement deltas and clears only the matching partial", () => {
    let state = initial([], { partial: { itemId: "live", text: "🦊 old tail" } });
    state = updateTimeline(state, {
      type: "text.delta",
      delta: { itemId: "live", offset: 2, delta: " new" },
    });
    expect(state.partial?.text).toBe("🦊 new");
    expect(updateTimeline(state, { type: "text.clear", clear: { itemId: "other" } })).toBe(state);
    expect(
      updateTimeline(state, { type: "text.clear", clear: { itemId: "live" } }).partial,
    ).toBeNull();

    const disconnected = updateTimeline(state, { type: "disconnect" });
    expect(disconnected.partial).toBeNull();
    expect(disconnected.cursor).toEqual(state.cursor);
    expect(
      updateTimeline(disconnected, {
        type: "text.delta",
        delta: { itemId: "live", offset: 2, delta: " tail" },
      }),
    ).toBe(disconnected);
    state = updateTimeline(disconnected, {
      type: "text.delta",
      delta: { itemId: "live", offset: 0, delta: "full" },
    });
    expect(state.partial?.text).toBe("full");
    const committed = updateTimeline(state, {
      type: "timeline",
      event: message(5, "live", "final"),
    });
    expect(committed.partial).toBeNull();
    expect(orderedItems(committed.rows)[0]).toMatchObject({ text: "final" });
  });

  it("merges older pages without rewinding live state or reviving older versions", () => {
    const boundary = message(6, "boundary", "boundary");
    const first = message(2, "first", "first");
    const older = message(4, "changed", "older");
    const latest = message(8, "changed", "latest");
    const start = initial([boundary], { timeline: page([boundary], true) });
    const live = updateTimeline(start, { type: "timeline", event: latest });
    const backfill = {
      type: "page",
      before: boundary.cursor,
      page: page([first, older]),
      generation: start.generation,
    } as const;
    const merged = updateTimeline(live, backfill);
    expect(orderedItems(merged.rows)).toEqual([first.item, latest.item, boundary.item]);
    expect(merged.cursor).toEqual(latest.cursor);
    expect(merged.nextBefore).toBeNull();
    expect(updateTimeline(merged, backfill)).toBe(merged);

    const reset = updateTimeline(live, {
      type: "snapshot",
      snapshot: {
        reset: true,
        cursor: boundary.cursor,
        partial: null,
        timeline: page([boundary], true),
      },
    });
    // Even a reset with the same paging cursor invalidates a request already in flight.
    expect(updateTimeline(reset, backfill)).toBe(reset);
  });

  it("keeps active/queued state independent of intermediate messages and unanswered prompts", () => {
    const prompt = {
      cursor: cursor(1),
      item: { type: "user.prompt", itemId: "prompt", text: "hello" },
    } as const;
    const active = updateTimeline(initial([prompt]), {
      type: "run.state",
      runState: { active: true, queued: 0 },
    });
    const intermediate = updateTimeline(active, {
      type: "timeline",
      event: message(2, "step", "Working"),
    });
    expect(isRunning(intermediate.runState)).toBe(true);
    const queued = updateTimeline(intermediate, {
      type: "run.state",
      runState: { active: false, queued: 1 },
    });
    expect(isRunning(queued.runState)).toBe(true);
    const failed = updateTimeline(queued, {
      type: "run.state",
      runState: { active: false, queued: 0 },
    });
    expect(isRunning(failed.runState)).toBe(false);
    expect(isRunning(updateTimeline(active, { type: "disconnect" }).runState)).toBe(false);
  });
});
