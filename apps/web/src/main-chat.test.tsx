import { EMPTY_LEDGER } from "@txtbx/protocol";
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

function connectMain(stream: Source) {
  const cursor = { logId: "main", seq: 1 };
  stream.frame("snapshot", "main:1", {
    cursor,
    reset: false,
    partial: null,
    ledger: EMPTY_LEDGER,
    timeline: { events: [], nextBefore: null, hasMore: false },
  });
  stream.frame("run.state", "", { active: false, queued: 0 });
  stream.frame("ready", "", cursor);
  flush();
}
