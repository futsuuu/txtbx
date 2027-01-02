import { CreateInboxItemRequestSchema, parseWire } from "@txtbx/protocol";
import { flush } from "solid-js";
import { expect, test, vi } from "vite-plus/test";
import { button, enterValue, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { InboxPanel } from "./inbox-panel.tsx";

test("reuses the creation key only when retrying the same type, title, and body", async ({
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
  const type = container.querySelector("select")!;
  expect([...type.options].map((option) => option.text)).toEqual([
    "Proposal",
    "Instruction",
    "Question",
    "Notice",
  ]);
  expect(type.value).toBe("proposal");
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

  type.value = "question";
  type.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  submit();
  const retyped = submission(4);
  expect(retyped).toEqual({ ...renamed, type: "question", creationKey: expect.any(String) });
  expect(retyped.creationKey).not.toBe(renamed.creationKey);
  await waitForFailure();

  enterValue(title, "  Changed title  ");
  enterValue(body, "  New context  ");
  fetch.mockResolvedValueOnce(
    Response.json(
      {
        id: "inbox-06ab83c8-f000-4646-855b-4cdf4189b903",
        type: "question",
        title: "Changed title",
        body: "New context",
        status: "open",
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      },
      { status: 201 },
    ),
  );
  submit();
  expect(submission(5)).toEqual(retyped);
  expect(type.disabled).toBe(true);
  expect(title.readOnly).toBe(true);
  expect(body.readOnly).toBe(true);
  await vi.waitFor(() => expect(type.value).toBe("proposal"));
  expect(type.disabled).toBe(false);
  expect(title.value).toBe("");
  expect(body.value).toBe("");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("Inbox is empty.");
});
