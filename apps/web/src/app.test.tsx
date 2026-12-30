import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { ApprovalRecord, TaskRecord, TimelineItem, WorkRecord } from "@txtbx/protocol";
import { OPENUI_SURFACE_FORMAT, OPENUI_SURFACE_VERSION } from "@txtbx/surface-openui";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount } from "../tests/dom.ts";
import { Source } from "../tests/event-source.ts";
import { App } from "./app.tsx";

const day = "2026-12-28T00:00:00.000Z";
const workRecord: WorkRecord = {
  work: {
    id: "worker",
    objective: "Worker objective",
    context: "",
    acceptanceCriteria: [],
    capabilities: [],
    cwd: "/tmp",
    maxTurns: 1,
    model: { provider: "fixture", modelId: "fixture" },
    createdAt: day,
  },
  status: "running",
  parentConversationId: "1",
  workerConversationId: "2",
  updatedAt: day,
};
const approval: ApprovalRecord = {
  id: "approval",
  status: "approved",
  reason: "Required",
  createdAt: day,
  decidedAt: day,
  invocation: {
    id: "change",
    principal: { kind: "system", id: "test" },
    capability: "fixture.change",
    arguments: {},
    requestedAt: day,
  },
  result: { status: "not_implemented", invocationId: "change", message: "No executor yet" },
};

const cursor = (seq: number, logId = "root") => ({ logId, seq });
const timeline = (events: Array<unknown>) => ({ events, nextBefore: null, hasMore: false });

beforeEach(() => {
  Source.connections = [];
  vi.stubGlobal("EventSource", Source);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("keeps prompts literal and updates streamed Markdown without replacing unchanged blocks", () => {
  const container = mount(() => <App />);
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: EMPTY_LEDGER,
    timeline: timeline([
      { cursor: cursor(1), item: { type: "user.prompt", itemId: "prompt", text: "**Write**" } },
    ]),
  });
  const prefix = "## Still working\n\n文中**強";
  root.frame("text.delta", "", { itemId: "answer", offset: 0, delta: prefix });
  flush();
  expect(container.querySelector(".plain")?.textContent).toBe("You: **Write**");
  const heading = container.querySelector(".markdown h2");
  expect(heading?.textContent).toBe("Still working");
  expect(container.querySelector(".markdown strong")?.textContent).toBe("強");

  const delta = "調**です。[詳細](https://exa";
  root.frame("text.delta", "", { itemId: "answer", offset: prefix.length, delta });
  flush();
  expect(container.querySelector(".markdown h2")).toBe(heading);
  expect(container.querySelector(".markdown")?.textContent).toContain("詳細");
  expect(container.querySelector(".markdown a")).toBeNull();

  root.frame("timeline", "root:2", {
    cursor: cursor(2),
    item: { type: "orchestrator.message", itemId: "answer", text: prefix + delta + "mple.com)" },
  });
  flush();
  expect(container.querySelector(".markdown a")?.getAttribute("href")).toBe("https://example.com");
  expect(container.querySelectorAll(".markdown h2")).toHaveLength(1);
});

test("renders artifacts embedded in the snapshot timeline and live events", () => {
  const container = mount(() => <App />);
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: EMPTY_LEDGER,
    timeline: timeline([{ cursor: cursor(1), item: surfaceItem("stored", "Stored surface") }]),
  });
  flush();
  expect(container.querySelector(".surface")?.textContent).toContain("Stored surface");

  root.frame("timeline", "root:2", {
    cursor: cursor(2),
    item: surfaceItem("live", "Live surface"),
  });
  flush();
  expect([...container.querySelectorAll(".surface")].map((element) => element.textContent)).toEqual(
    ["Stored surface", "Live surface"],
  );
});

test("lists tasks from the ledger, submits a new title, and upserts live task items", async () => {
  const stored: TaskRecord = {
    id: "stored-task",
    title: "Stored task",
    status: "blocked",
    createdAt: day,
    updatedAt: day,
  };
  const created: TaskRecord = { ...stored, id: "new-task", title: "New task", status: "open" };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json(created, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  const container = mount(() => <App />);
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    timeline: timeline([]),
    ledger: { ...EMPTY_LEDGER, tasks: { [stored.id]: stored } },
  });
  root.frame("run.state", "", { active: false, queued: 0 });
  root.frame("ready", "", cursor(1));
  flush();
  const taskSection = container.querySelector('[aria-labelledby="tasks-heading"]')!;
  const field = taskSection.querySelector("input")!;
  expect(taskSection.querySelector("li")?.textContent).toBe("Stored task — blocked");
  expect(button(taskSection, "Add task").disabled).toBe(true);
  enterValue(field, "  New task  ");
  button(taskSection, "Add task").click();
  await vi.waitFor(() => expect(field.value).toBe(""));
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: expect.any(String),
  });
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    title: "New task",
    requestId: expect.any(String),
  });

  root.frame("timeline", "root:2", {
    cursor: cursor(2),
    item: { type: "task", itemId: created.id, record: created },
  });
  flush();
  expect(taskSection.querySelector("li:last-child")?.textContent).toBe("New task — open");
  root.frame("timeline", "root:3", {
    cursor: cursor(3),
    item: {
      type: "task",
      itemId: created.id,
      record: { ...created, status: "done", result: "Delivered" },
    },
  });
  flush();
  expect([...taskSection.querySelectorAll("li")].map((element) => element.textContent)).toEqual([
    "Stored task — blocked",
    "New task — done",
  ]);
  const entries = container.querySelectorAll(".timeline li");
  expect(entries).toHaveLength(1);
  expect(entries[0]?.textContent).toContain("Task: New task — done");
  expect(entries[0]?.textContent).toContain("Delivered");
});

test("keeps the worker feed mounted through an orchestrator reset and restores orchestrator controls", () => {
  const container = mount(() => <App />);
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: { ...EMPTY_LEDGER, works: { worker: workRecord } },
    timeline: timeline([
      { cursor: cursor(1), item: { type: "work", itemId: "worker", record: workRecord } },
    ]),
  });
  root.frame("run.state", "", { active: true, queued: 0 });
  root.frame("ready", "", cursor(1));
  flush();
  button(container, "Worker objective").click();
  flush();

  const worker = Source.connections[1];
  expect(worker.url).toBe("/api/works/worker/events");
  worker.frame("snapshot", "worker:1", {
    workId: "worker",
    cursor: cursor(1, "worker"),
    reset: false,
    partial: { itemId: "partial", text: "**Worker streaming" },
    timeline: timeline([
      {
        cursor: cursor(1, "worker"),
        item: {
          type: "worker.message",
          itemId: "worker-message",
          text: "## Worker output",
          toolCalls: [],
          outcome: "completed",
        },
      },
    ]),
  });
  worker.frame("ready", "", cursor(1, "worker"));
  flush();
  const panel = container.querySelector('[aria-label="Worker timeline"]')!;
  expect(panel.querySelector(".markdown h2")?.textContent).toBe("Worker output");
  expect(panel.querySelector(".markdown strong")?.textContent).toBe("Worker streaming");
  expect(container.querySelector("textarea")?.closest("[hidden]")).not.toBeNull();
  expect(button(container, "Abort").disabled).toBe(false);

  root.onerror?.(new Event("error"));
  flush();
  expect(findButton(container, "Abort")).toBeUndefined();
  vi.advanceTimersByTime(1000);
  const resumed = Source.connections[2];
  expect(resumed.url).toBe("/api/events?since=root%3A1");
  resumed.frame("snapshot", "root:2", {
    cursor: cursor(2),
    reset: true,
    partial: null,
    ledger: { ...EMPTY_LEDGER, works: { worker: workRecord }, approvals: { approval } },
    timeline: timeline([
      { cursor: cursor(2), item: { type: "approval", itemId: "approval", record: approval } },
    ]),
  });
  resumed.frame("run.state", "", { active: true, queued: 0 });
  resumed.frame("ready", "", cursor(2));
  flush();
  expect(button(container, "Abort").disabled).toBe(false);
  expect(container.querySelector('[aria-label="Worker timeline"]')).toBe(panel);
  expect(panel.querySelector(".markdown strong")?.textContent).toBe("Worker streaming");
  expect(Source.connections.map(({ url }) => url)).toEqual([
    "/api/events",
    "/api/works/worker/events",
    "/api/events?since=root%3A1",
  ]);

  button(panel, "Back to orchestrator").click();
  flush();
  expect(worker.closed).toBe(true);
  expect(container.querySelector("textarea")?.closest("[hidden]")).toBeNull();
  expect(container.querySelector('[aria-label="Orchestrator timeline"]')?.textContent).toContain(
    "not_implemented: No executor yet",
  );
});

function surfaceItem(id: string, text: string): TimelineItem {
  return {
    type: "surface",
    itemId: id,
    artifact: {
      id,
      format: OPENUI_SURFACE_FORMAT,
      version: OPENUI_SURFACE_VERSION,
      payload: { program: `root = Text(${JSON.stringify(text)})` },
      capabilities: [],
      createdBy: { kind: "orchestrator", id: "1" },
      createdAt: day,
      revision: 1,
    },
  };
}
