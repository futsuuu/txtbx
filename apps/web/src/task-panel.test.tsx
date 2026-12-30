import { CreateTaskRequestSchema, parseWire } from "@txtbx/protocol";
import { flush } from "solid-js";
import { expect, test, vi } from "vite-plus/test";
import { button, enterValue, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { TaskPanel } from "./task-panel.tsx";

test("reuses the task request ID only when retrying unchanged form content", async ({
  onTestFinished,
}) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Connection lost"));
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const container = mount(() => (
    <TaskPanel projectPath={projectPath} tasks={new Map()} connected hidden={false} />
  ));
  const title = container.querySelector("input")!;
  const add = button(container, "Add task");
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
    parseWire(CreateTaskRequestSchema, JSON.parse(String(fetch.mock.calls[call]?.[1]?.body)));
  const firstSubmission = submission(0);
  expect(firstSubmission).toEqual({ title: "Original title", requestId: expect.any(String) });

  submit();
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  await waitForFailure();

  enterValue(title, "Changed title");
  submit();
  const changedSubmission = submission(2);
  expect(changedSubmission).toEqual({ title: "Changed title", requestId: expect.any(String) });
  expect(changedSubmission.requestId).not.toBe(firstSubmission.requestId);
  await waitForFailure();
});
