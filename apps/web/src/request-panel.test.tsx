import { CreateRequestRequestSchema, parseWire } from "@txtbx/protocol";
import { flush } from "solid-js";
import { expect, test, vi } from "vite-plus/test";
import { button, enterValue, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { RequestPanel } from "./request-panel.tsx";

test("reuses the creation key only when retrying unchanged request content", async ({
  onTestFinished,
}) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Connection lost"));
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const container = mount(() => (
    <RequestPanel
      projectPath={projectPath}
      requests={new Map()}
      tasks={new Map()}
      connected
      hidden={false}
    />
  ));
  const title = container.querySelector("input")!;
  const description = container.querySelector("textarea")!;
  const add = button(container, "Add request");
  const submit = () => {
    add.click();
    flush();
  };
  const waitForFailure = () =>
    vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
      expect(add.disabled).toBe(false);
    });

  enterValue(title, "Original title");
  submit();
  await waitForFailure();
  const submission = (call: number) =>
    parseWire(CreateRequestRequestSchema, JSON.parse(String(fetch.mock.calls[call]?.[1]?.body)));
  const first = submission(0);
  expect(first).toEqual({ title: "Original title", requestId: expect.any(String) });

  submit();
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  await waitForFailure();

  enterValue(description, "New context");
  submit();
  const described = submission(2);
  expect(described).toEqual({
    ...first,
    description: "New context",
    requestId: expect.any(String),
  });
  expect(described.requestId).not.toBe(first.requestId);
  await waitForFailure();

  enterValue(title, "Changed title");
  submit();
  const renamed = submission(3);
  expect(renamed).toEqual({ ...described, title: "Changed title", requestId: expect.any(String) });
  expect(renamed.requestId).not.toBe(described.requestId);
  await waitForFailure();
});
