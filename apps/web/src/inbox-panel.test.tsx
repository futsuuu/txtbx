import { CreateInboxItemRequestSchema, parseWire } from "@txtbx/protocol";
import { flush } from "solid-js";
import { expect, test, vi } from "vite-plus/test";
import { button, enterValue, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { InboxPanel } from "./inbox-panel.tsx";

test("reuses the creation key only when retrying unchanged proposal content", async ({
  onTestFinished,
}) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Connection lost"));
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const container = mount(() => (
    <InboxPanel
      projectPath={projectPath}
      inbox={new Map()}
      tasks={new Map()}
      connected
      hidden={false}
    />
  ));
  const title = container.querySelector("input")!;
  const body = container.querySelector("textarea")!;
  expect(container.textContent).toContain("Inbox is empty.");
  const send = button(container, "Send to inbox");
  const submit = () => {
    send.click();
    flush();
  };
  const waitForFailure = () =>
    vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
      expect(send.disabled).toBe(false);
    });

  enterValue(title, "Original title");
  submit();
  await waitForFailure();
  const submission = (call: number) =>
    parseWire(CreateInboxItemRequestSchema, JSON.parse(String(fetch.mock.calls[call]?.[1]?.body)));
  const first = submission(0);
  expect(first).toEqual({
    type: "proposal",
    title: "Original title",
    creationKey: expect.any(String),
  });

  submit();
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  await waitForFailure();

  enterValue(body, "New context");
  submit();
  const withBody = submission(2);
  expect(withBody).toEqual({
    ...first,
    body: "New context",
    creationKey: expect.any(String),
  });
  expect(withBody.creationKey).not.toBe(first.creationKey);
  await waitForFailure();

  enterValue(title, "Changed title");
  submit();
  const renamed = submission(3);
  expect(renamed).toEqual({ ...withBody, title: "Changed title", creationKey: expect.any(String) });
  expect(renamed.creationKey).not.toBe(withBody.creationKey);
  await waitForFailure();
});
