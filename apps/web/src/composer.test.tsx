import { EMPTY_LEDGER } from "@txtbx/protocol";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { Composer, ComposerScope } from "./composer.tsx";

afterEach(() => vi.unstubAllGlobals());

test("retries the same submission after losing a run response", async () => {
  const first = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(
      Response.json({
        status: "unanswered",
        answer: "",
        reason: "aborted",
        ledger: EMPTY_LEDGER,
        surfaces: {},
      }),
    );
  vi.stubGlobal("fetch", fetch);
  const container = mount(() => (
    <ComposerScope>
      <Composer path={projectPath} showPrompt connected running={false} />
    </ComposerScope>
  ));
  const prompt = container.querySelector("textarea")!;
  expect(button(container, "Send").disabled).toBe(true);
  enterValue(prompt, "Send **once**");
  button(container, "Send").click();
  container.querySelector("form")!.requestSubmit();
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe(`/api${projectPath}/run`);
  expect(JSON.parse(String(options?.body))).toEqual({
    prompt: "Send **once**",
    requestId: expect.any(String),
  });

  first.reject(new Error("Connection lost"));
  await vi.waitFor(() => expect(button(container, "Retry send").disabled).toBe(false));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
  expect(prompt.readOnly).toBe(true);
  button(container, "Retry send").click();
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  await vi.waitFor(() => expect(prompt.value).toBe(""));
  expect(findButton(container, "Retry send")).toBeUndefined();
});

test("offers Abort without labeling a new prompt queued when only a worker is running", () => {
  const [workRunning, setWorkRunning] = createSignal(true);
  const container = mount(() => (
    <ComposerScope>
      <Composer
        path={projectPath}
        showPrompt
        connected
        running={false}
        workRunning={workRunning()}
      />
    </ComposerScope>
  ));
  expect(button(container, "Abort").disabled).toBe(false);
  expect(button(container, "Send").textContent).toBe("Send");
  setWorkRunning(false);
  flush();
  expect(findButton(container, "Abort")).toBeUndefined();
});

test("keeps Abort available during a run started elsewhere, even with the prompt hidden", async () => {
  const abort = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValue(abort.promise);
  vi.stubGlobal("fetch", fetch);
  const [running, setRunning] = createSignal(false);
  const container = mount(() => (
    <ComposerScope>
      <Composer path={projectPath} showPrompt={false} connected running={running()} />
    </ComposerScope>
  ));
  expect(findButton(container, "Abort")).toBeUndefined();

  setRunning(true);
  flush();
  expect(container.querySelector("textarea")?.closest("[hidden]")).not.toBeNull();
  const control = button(container, "Abort");
  control.click();
  flush();
  expect(control.disabled).toBe(true);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api${projectPath}/abort`, { method: "POST" });
  setRunning(false);
  abort.resolve(Response.json({ status: "aborted" }));
  await vi.waitFor(() => expect(findButton(container, "Abort")).toBeUndefined());
});
