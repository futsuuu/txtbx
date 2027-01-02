import { EMPTY_LEDGER } from "@txtbx/protocol";
import type {
  ApprovalRecord,
  InboxItem,
  TaskRecord,
  TimelineItem,
  WorkRecord,
} from "@txtbx/protocol";
import { OPENUI_SURFACE_FORMAT, OPENUI_SURFACE_VERSION } from "@txtbx/surface-openui";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount, navigateTo } from "../tests/dom.ts";
import { Source } from "../tests/event-source.ts";
import { firstProject, projectPath, secondProject } from "../tests/projects.ts";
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

test("keeps prompts literal and updates streamed Markdown without replacing unchanged blocks", async () => {
  const container = await mountWorkspace();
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

test("renders artifacts embedded in the snapshot timeline and live events", async () => {
  const container = await mountWorkspace();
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

test("lists inbox items from the ledger, submits a proposal, and upserts live triage decisions", async () => {
  const stored: InboxItem = {
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b903",
    type: "proposal",
    title: "Stored proposal",
    status: "open",
    createdAt: day,
    updatedAt: day,
  };
  const created = {
    ...stored,
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b904",
    title: "New proposal",
    body: "  Missing <button>\nPlease restore it.  ",
  } satisfies InboxItem;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(created, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  const container = await mountWorkspace();
  const [root] = Source.connections;
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    timeline: timeline([]),
    ledger: { ...EMPTY_LEDGER, inbox: { [stored.id]: stored } },
  });
  root.frame("run.state", "", { active: true, queued: 0 });
  root.frame("ready", "", cursor(1));
  flush();
  const section = container.querySelector('[aria-labelledby="inbox-heading"]')!;
  const title = section.querySelector("input")!;
  const body = section.querySelector("textarea")!;
  expect(section.querySelector("li")?.textContent).toBe("Stored proposal — proposal/open");
  expect(button(section, "Send to inbox").disabled).toBe(true);
  enterValue(title, "  New proposal  ");
  enterValue(body, created.body);
  button(section, "Send to inbox").click();
  await vi.waitFor(() => expect(title.value).toBe(""));
  expect(body.value).toBe("");
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api${projectPath}/inbox`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: expect.any(String),
  });
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    title: "New proposal",
    type: "proposal",
    body: created.body,
    creationKey: expect.any(String),
  });
  expect(section.querySelectorAll("li")).toHaveLength(1);
  root.frame("timeline", "root:2", {
    cursor: cursor(2),
    item: { type: "inbox.item", itemId: created.id, record: created },
  });
  flush();
  const added = section.querySelector("li:last-child");
  expect(added?.textContent).toContain("New proposal — proposal/open");
  expect(added?.querySelector("div")?.textContent).toBe(created.body);
  expect(added?.querySelector("button")).toBeNull();
  root.frame("timeline", "root:3", {
    cursor: cursor(3),
    item: {
      type: "inbox.item",
      itemId: created.id,
      record: { ...created, status: "declined", statusReason: "Already supported" },
    },
  });
  flush();
  expect(section.querySelector("li:last-child")?.textContent).toContain(
    "New proposal — proposal/declined",
  );
  expect(section.querySelector("li:last-child")?.textContent).toContain("Already supported");
  const entries = container.querySelectorAll(".timeline li");
  expect(entries).toHaveLength(1);
  expect(entries[0]?.textContent).toContain("Inbox: Proposal — New proposal — declined");
});

test("lists read-only tasks and shows completion only after all linked tasks are done", async () => {
  const container = await mountWorkspace();
  const [root] = Source.connections;
  const proposal: InboxItem = {
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b905",
    type: "proposal",
    title: "Export files",
    status: "accepted",
    createdAt: day,
    updatedAt: day,
  };
  const first: TaskRecord = {
    id: "first",
    title: "Write the export",
    status: "open",
    inboxItemIds: [proposal.id],
    createdAt: day,
    updatedAt: day,
  };
  const second: TaskRecord = { ...first, id: "second", title: "Show the export" };
  const unrelated: TaskRecord = {
    ...first,
    id: "unrelated",
    title: "Other work",
    inboxItemIds: [],
  };
  root.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    timeline: timeline([]),
    ledger: {
      ...EMPTY_LEDGER,
      inbox: { [proposal.id]: proposal },
      tasks: { first, second, unrelated },
    },
  });
  flush();
  const inboxSection = container.querySelector('[aria-labelledby="inbox-heading"]')!;
  const taskSection = container.querySelector('[aria-labelledby="tasks-heading"]')!;
  expect(taskSection.querySelector("form")).toBeNull();
  expect(taskSection.querySelector("li")?.textContent).toBe("Write the export — open");

  root.frame("timeline", "root:2", {
    cursor: cursor(2),
    item: { type: "task", itemId: first.id, record: { ...first, status: "done" } },
  });
  flush();
  expect(taskSection.querySelector("li")?.textContent).toBe("Write the export — done");
  expect(inboxSection.querySelector("li")?.textContent).toBe("Export files — proposal/accepted");

  root.frame("timeline", "root:3", {
    cursor: cursor(3),
    item: {
      type: "task",
      itemId: second.id,
      record: { ...second, status: "done", result: "Delivered" },
    },
  });
  flush();
  expect(inboxSection.querySelector("li")?.textContent).toBe(
    "Export files — proposal/accepted (complete)",
  );
  expect(container.querySelector(".timeline li:last-child")?.textContent).toContain("Delivered");
});

test("keeps the worker feed mounted through an orchestrator reset and restores orchestrator controls", async () => {
  const container = await mountWorkspace();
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
  expect(worker.url).toBe(`/api${projectPath}/works/worker/events`);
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
  expect(container.querySelector("#prompt")?.closest("[hidden]")).not.toBeNull();
  expect(button(container, "Abort").disabled).toBe(false);

  root.onerror?.(new Event("error"));
  flush();
  expect(findButton(container, "Abort")).toBeUndefined();
  vi.advanceTimersByTime(1000);
  const resumed = Source.connections[2];
  expect(resumed.url).toBe(`/api${projectPath}/events?since=root%3A1`);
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
    `/api${projectPath}/events`,
    `/api${projectPath}/works/worker/events`,
    `/api${projectPath}/events?since=root%3A1`,
  ]);

  button(panel, "Back to orchestrator").click();
  flush();
  expect(worker.closed).toBe(true);
  expect(container.querySelector("#prompt")?.closest("[hidden]")).toBeNull();
  expect(button(container, "Send").disabled).toBe(true);
  expect(container.querySelector('[aria-label="Orchestrator timeline"]')?.textContent).toContain(
    "not_implemented: No executor yet",
  );
});

test("switches projects without carrying over worker streams, ledger records, or a prompt draft", async () => {
  const container = await mountWorkspace();
  const [first] = Source.connections;
  const task: TaskRecord = {
    id: "task",
    title: "First project task",
    status: "open",
    inboxItemIds: ["inbox-06ab83c8-f000-4646-855b-4cdf4189b905"],
    createdAt: day,
    updatedAt: day,
  };
  const proposal: InboxItem = {
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b905",
    type: "proposal",
    title: "First project proposal",
    status: "open",
    createdAt: day,
    updatedAt: day,
  };
  first.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: {
      ...EMPTY_LEDGER,
      works: { worker: workRecord },
      tasks: { task },
      inbox: { [proposal.id]: proposal },
    },
    timeline: timeline([
      { cursor: cursor(1), item: { type: "work", itemId: "worker", record: workRecord } },
    ]),
  });
  flush();
  expect(container.textContent).toContain(task.title);
  expect(container.textContent).toContain(proposal.title);
  enterValue(container.querySelector<HTMLTextAreaElement>("#prompt")!, "First project draft");
  button(container, "Worker objective").click();
  flush();
  const worker = Source.connections[1];

  navigateTo(`/projects/${secondProject.id}`);
  await waitForStreams(3);
  expect(first.closed).toBe(true);
  expect(worker.closed).toBe(true);
  expect(Source.connections[2]?.url).toBe(`/api/projects/${secondProject.id}/events`);
  expect(container.querySelector<HTMLTextAreaElement>("#prompt")?.value).toBe("");
  expect(container.textContent).not.toContain(task.title);
  expect(container.textContent).not.toContain(proposal.title);
  expect(container.querySelector('[aria-label="Worker timeline"]')).toBeNull();
});

test("keeps failed prompt submissions isolated by project and can discard a retry", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Connection lost"));
  vi.stubGlobal("fetch", fetch);
  const container = await mountWorkspace();
  const prompt = () => container.querySelector<HTMLTextAreaElement>("#prompt")!;
  connectProject(Source.connections[0]);
  enterValue(prompt(), "First project prompt");
  button(container, "Send").click();
  await vi.waitFor(() => expect(button(container, "Retry send").disabled).toBe(false));

  navigateTo(`/projects/${secondProject.id}`);
  await waitForStreams(2);
  connectProject(Source.connections[1]);
  expect(prompt().value).toBe("");
  expect(findButton(container, "Retry send")).toBeUndefined();
  enterValue(prompt(), "Second project draft");

  navigateTo(projectPath);
  await waitForStreams(3);
  connectProject(Source.connections[2]);
  expect(prompt().value).toBe("First project prompt");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
  button(container, "Discard retry").click();
  flush();
  expect(prompt().value).toBe("");
  expect(prompt().readOnly).toBe(false);
  expect(container.querySelector('[role="alert"]')).toBeNull();

  enterValue(prompt(), "First project prompt");
  button(container, "Send").click();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    `/api${projectPath}/run`,
    `/api${projectPath}/run`,
  ]);
  expect(fetch.mock.calls[1][1]?.body).not.toBe(fetch.mock.calls[0][1]?.body);
});

test("renders the fallback for unmatched URLs without opening a stream", () => {
  const container = mountAt("/projects/unknown/extra");
  expect(container.querySelector("h2")?.textContent).toContain("404");
  expect(container.querySelector("nav a[href='/projects']")).not.toBeNull();
  expect(Source.connections).toHaveLength(0);
});

test("creates and opens a project from an empty registry", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(firstProject, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  const container = mountAt("/projects");
  await vi.waitFor(() => {
    flush();
    expect(container.textContent).toContain("No projects");
  });
  expect(Source.connections).toHaveLength(0);
  const [name, root] = container.querySelectorAll("input");
  enterValue(name, firstProject.name);
  enterValue(root, firstProject.root);
  button(container, "Create project").click();
  await waitForStreams(1);
  expect(fetch).toHaveBeenLastCalledWith("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: firstProject.name, root: firstProject.root }),
  });
  expect(location.pathname).toBe(projectPath);
  expect(Source.connections[0]?.url).toBe(`/api${projectPath}/events`);
});

test("refreshes to show externally registered projects and opens a project link", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json([firstProject]))
    .mockResolvedValueOnce(Response.json([secondProject, firstProject]));
  vi.stubGlobal("fetch", fetch);
  const container = mountAt("/projects");
  const links = () => [...container.querySelectorAll<HTMLAnchorElement>(".projects li a")];
  await vi.waitFor(() => expect(links().map(({ textContent }) => textContent)).toEqual(["First"]));

  button(container, "Refresh projects").click();
  await vi.waitFor(() =>
    expect(links().map(({ textContent }) => textContent)).toEqual(["Second", "First"]),
  );
  expect(location.pathname).toBe("/projects");
  expect(Source.connections).toHaveLength(0);
  links()[0].click();
  await waitForStreams(1);
  expect(location.pathname).toBe(`/projects/${secondProject.id}`);
  expect(Source.connections[0]?.url).toBe(`/api/projects/${secondProject.id}/events`);
});

test("retries loading projects after an initial failure and enables creation", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: "Daemon unavailable" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetch);
  const container = mountAt("/projects");
  const [name, root] = container.querySelectorAll("input");
  enterValue(name, firstProject.name);
  enterValue(root, firstProject.root);
  await vi.waitFor(() => {
    flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Daemon unavailable");
  });
  expect(button(container, "Create project").disabled).toBe(true);

  button(container, "Refresh projects").click();
  await vi.waitFor(() => {
    flush();
    expect(button(container, "Create project").disabled).toBe(false);
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

function mountAt(path: string) {
  history.replaceState(null, "", path);
  return mount(() => <App />);
}

async function mountWorkspace() {
  const container = mountAt(projectPath);
  await waitForStreams(1);
  return container;
}

function waitForStreams(count: number) {
  return vi.waitFor(() => {
    flush();
    expect(Source.connections).toHaveLength(count);
  });
}

function connectProject(stream: Source) {
  stream.frame("snapshot", "root:1", {
    cursor: cursor(1),
    reset: false,
    partial: null,
    ledger: EMPTY_LEDGER,
    timeline: timeline([]),
  });
  stream.frame("run.state", "", { active: false, queued: 0 });
  stream.frame("ready", "", cursor(1));
  flush();
}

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
