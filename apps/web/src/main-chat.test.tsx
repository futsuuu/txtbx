import { EMPTY_LEDGER } from "@txtbx/protocol";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount } from "../tests/dom.ts";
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
