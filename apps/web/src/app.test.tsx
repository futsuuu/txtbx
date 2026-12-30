import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { ApprovalRecord, AssignmentRecord, TimelineItem } from "@txtbx/protocol";
import { OPENUI_SURFACE_FORMAT, OPENUI_SURFACE_VERSION } from "@txtbx/surface-openui";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { button, findButton, mount } from "../tests/dom.ts";
import { Source } from "../tests/event-source.ts";
import { App } from "./app.tsx";

const day = "2026-12-28T00:00:00.000Z";
const assignment: AssignmentRecord = {
  assignment: {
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
    item: { type: "coordinator.message", itemId: "answer", text: prefix + delta + "mple.com)" },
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

test("keeps the worker feed mounted through a coordinator reset and restores coordinator controls", () => {
  const container = mount(() => <App />);
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: { ...EMPTY_LEDGER, assignments: { worker: assignment } },
    timeline: timeline([
      { cursor: cursor(1), item: { type: "assignment", itemId: "worker", record: assignment } },
    ]),
  });
  root.frame("run.state", "", { active: true, queued: 0 });
  root.frame("ready", "", cursor(1));
  flush();
  button(container, "Worker objective").click();
  flush();

  const worker = Source.connections[1];
  expect(worker.url).toBe("/api/assignments/worker/events");
  worker.frame("snapshot", "worker:1", {
    assignmentId: "worker",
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
    ledger: { ...EMPTY_LEDGER, assignments: { worker: assignment }, approvals: { approval } },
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
    "/api/assignments/worker/events",
    "/api/events?since=root%3A1",
  ]);

  button(panel, "Back to coordinator").click();
  flush();
  expect(worker.closed).toBe(true);
  expect(container.querySelector("textarea")?.closest("[hidden]")).toBeNull();
  expect(container.querySelector('[aria-label="Coordinator timeline"]')?.textContent).toContain(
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
      createdBy: { kind: "coordinator", id: "1" },
      createdAt: day,
      revision: 1,
    },
  };
}
