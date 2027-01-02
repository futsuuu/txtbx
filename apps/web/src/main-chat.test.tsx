import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { InboxItem } from "@txtbx/protocol";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount, navigateTo } from "../tests/dom.ts";
import { Source } from "../tests/event-source.ts";
import { mainInspection } from "../tests/main-chat.ts";
import { App } from "./app.tsx";

afterEach(() => vi.unstubAllGlobals());

test("initializes main chat from SSE independently of the inspection request and closes it on navigation", async () => {
  const pendingInspection = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: "Not ready" }, { status: 503 }))
    .mockReturnValueOnce(pendingInspection.promise)
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetch);
  Source.connections = [];
  vi.stubGlobal("EventSource", Source);
  history.replaceState(null, "", "/");
  const container = mount(() => <App />);
  const [main] = Source.connections;
  expect(main.url).toBe("/api/main/events");

  enterValue(container.querySelector("textarea")!, "Follow-up");
  expect(button(container, "Send").disabled).toBe(true);
  const cursor = { logId: "main", seq: 3 };
  main.frame("snapshot", "main:3", {
    cursor,
    reset: false,
    partial: null,
    ledger: EMPTY_LEDGER,
    timeline: {
      hasMore: true,
      nextBefore: { logId: "main", seq: 2 },
      events: [{ cursor, item: { type: "user.prompt", itemId: "prompt", text: "**Literal**" } }],
    },
  });
  main.frame("run.state", "", { active: false, queued: 0 });
  flush();
  expect(button(container, "Send").disabled).toBe(true);
  main.frame("ready", "", cursor);
  flush();
  expect(button(container, "Send").disabled).toBe(false);
  expect(container.querySelector(".plain")?.textContent).toBe("You: **Literal**");
  expect(container.textContent).toContain("Showing recent history.");
  expect(findButton(container, "Load more")).toBeUndefined();

  await vi.waitFor(() => expect(container.textContent).toContain("Could not load model status"));
  button(container, "Retry model status").click();
  expect(fetch.mock.calls[1][0]).toBe("/api/main/snapshot");

  container.querySelector<HTMLAnchorElement>('a[href="/projects"]')!.click();
  await vi.waitFor(() => expect(container.textContent).toContain("No projects"));
  expect(main.closed).toBe(true);
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
  pendingInspection.resolve(Response.json(mainInspection));
});

test("renders the main inbox from the snapshot and live upserts without adding chat rows", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(mainInspection));
  vi.stubGlobal("fetch", fetch);
  Source.connections = [];
  vi.stubGlobal("EventSource", Source);
  history.replaceState(null, "", "/");
  const container = mount(() => <App />);
  const [main] = Source.connections;
  const at = "2027-01-02T12:00:00.000Z";
  const question: InboxItem = {
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b901",
    projectId: "06ab83c8-f000-4646-855b-4cdf4189b904",
    relatedId: "inbox-06ab83c8-f000-4646-855b-4cdf4189b905",
    type: "question",
    title: "Export totals?",
    body: "<b>Only this month</b>",
    status: "open",
    createdAt: at,
    updatedAt: at,
  };
  const processed: InboxItem = {
    ...question,
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b902",
    type: "notice",
    title: "Totals confirmed",
    status: "done",
  };
  const notice: InboxItem = {
    ...processed,
    id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b903",
    title: "Report ready",
    status: "open",
  };
  connectMain(main, { [processed.id]: processed, [question.id]: question });
  const inbox = container.querySelector('section[aria-labelledby="main-inbox-heading"]')!;
  const openTitles = () =>
    [...inbox.querySelectorAll(":scope > ul > li")].map((row) => row.firstChild?.textContent);
  expect(openTitles()).toEqual(["Export totals?"]);
  expect(inbox.querySelector("a")?.getAttribute("href")).toBe(`/projects/${question.projectId}`);
  expect(inbox.querySelector("a")?.textContent).toBe(question.projectId);
  expect(inbox.textContent).toContain("<b>Only this month</b>");
  expect(inbox.querySelector("b")).toBeNull();
  expect(inbox.textContent).toContain(`Related item: ${question.relatedId}`);
  expect(inbox.querySelector("form")).toBeNull();
  const details = inbox.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("Totals confirmed — notice/done");

  function upsert(seq: number, record: InboxItem) {
    main.frame("timeline", `main:${seq}`, {
      cursor: { logId: "main", seq },
      item: { type: "inbox.item", itemId: record.id, record },
    });
    flush();
  }
  upsert(2, notice);
  expect(openTitles()).toEqual(["Export totals?", "Report ready"]);
  upsert(3, { ...notice, status: "done" });
  expect(openTitles()).toEqual(["Export totals?"]);
  expect(details.textContent).toContain("Processed (2)");
  expect(details.textContent).toContain("Report ready — notice/done");
  expect(details.open).toBe(false);
  expect(container.querySelector(".timeline li")).toBeNull();
  await vi.waitFor(() =>
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/main/snapshot"]),
  );

  navigateTo("/projects");
  await vi.waitFor(() => expect(main.closed).toBe(true));
  navigateTo("/");
  await vi.waitFor(() => expect(Source.connections).toHaveLength(2));
  connectMain(Source.connections[1]);
  upsert(4, notice);
  expect(container.textContent).toContain("Inbox is empty.");
  expect(container.textContent).not.toContain(notice.title);
});

test.each(["while away", "after returning"])(
  "retains the same main-chat submission when a response is lost %s",
  async (failure) => {
    const firstRun = Promise.withResolvers<Response>();
    const run = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(firstRun.promise)
      .mockResolvedValueOnce(
        Response.json({
          status: "unanswered",
          reason: "aborted",
          answer: "",
          ledger: EMPTY_LEDGER,
          surfaces: {},
        }),
      );
    vi.stubGlobal("fetch", (url: string, options?: RequestInit) =>
      url === "/api/main/run"
        ? run(url, options)
        : Promise.resolve(Response.json(url === "/api/main/snapshot" ? mainInspection : [])),
    );
    Source.connections = [];
    vi.stubGlobal("EventSource", Source);
    history.replaceState(null, "", "/");
    const container = mount(() => <App />);
    const prompt = () => container.querySelector<HTMLTextAreaElement>("#prompt")!;

    connectMain(Source.connections[0]);
    enterValue(prompt(), "Send a proposal to the first project");
    button(container, "Send").click();
    expect(run).toHaveBeenCalledTimes(1);
    navigateTo("/projects");
    await vi.waitFor(() => expect(container.textContent).toContain("No projects"));
    if (failure === "while away") {
      firstRun.reject(new Error("Connection lost"));
      await Promise.resolve();
    }

    navigateTo("/");
    await vi.waitFor(() => expect(Source.connections).toHaveLength(2));
    connectMain(Source.connections[1]);
    expect(prompt().value).toBe("Send a proposal to the first project");
    expect(prompt().readOnly).toBe(true);
    if (failure === "after returning") {
      expect(button(container, "Sending…").disabled).toBe(true);
      container.querySelector("form")!.requestSubmit();
      expect(run).toHaveBeenCalledTimes(1);
      firstRun.reject(new Error("Connection lost"));
    }
    await vi.waitFor(() => expect(button(container, "Retry send").disabled).toBe(false));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
    button(container, "Retry send").click();
    expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
    await vi.waitFor(() => expect(prompt().value).toBe(""));

    enterValue(prompt(), "Unsent draft");
    navigateTo("/projects");
    await vi.waitFor(() => expect(container.textContent).toContain("No projects"));
    navigateTo("/");
    await vi.waitFor(() => expect(Source.connections).toHaveLength(3));
    expect(prompt().value).toBe("");
    expect(prompt().readOnly).toBe(false);
    expect(findButton(container, "Retry send")).toBeUndefined();
  },
);

function connectMain(stream: Source, inbox: Record<string, InboxItem> = {}) {
  const cursor = { logId: "main", seq: 1 };
  stream.frame("snapshot", "main:1", {
    cursor,
    reset: false,
    partial: null,
    ledger: { ...EMPTY_LEDGER, inbox },
    timeline: { events: [], nextBefore: null, hasMore: false },
  });
  stream.frame("run.state", "", { active: false, queued: 0 });
  stream.frame("ready", "", cursor);
  flush();
}
