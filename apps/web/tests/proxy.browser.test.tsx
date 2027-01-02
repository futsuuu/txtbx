import { beforeEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";
import { App } from "../src/app.tsx";
import { mount } from "./dom.ts";
import { projectPath } from "./projects.ts";

beforeEach(async () => {
  const reset = await fetch("/api/__smoke", { method: "DELETE" });
  expect(reset.status).toBe(204);
});

test("the browser blocks cross-origin reads of proxied snapshot and SSE responses", async () => {
  const target = new URL(location.origin);
  target.hostname = target.hostname === "localhost" ? "127.0.0.1" : "localhost";
  for (const path of ["/snapshot", "/events"]) {
    await expect(fetch(new URL(`/api${projectPath}${path}`, target))).rejects.toThrow(TypeError);
  }

  const result = await fetch("/api/__smoke");
  expect(result.ok).toBe(true);
  expect(await result.json()).toMatchObject({
    crossOrigin: [
      { path: `${projectPath}/snapshot`, origin: location.origin },
      { path: `${projectPath}/events`, origin: location.origin },
    ],
  });
});

test("runs and aborts main chat over the proxy while rendering native SSE", async () => {
  mount(() => <App />);
  await page.getByRole("link", { name: "Projects" }).click();
  await expect.element(page.getByRole("link", { name: "First" })).toBeVisible();
  await page.getByRole("link", { name: "Main", exact: true }).click();
  await expect.element(page.getByRole("heading", { name: "Main chat" })).toBeVisible();
  await expect.element(page.getByText("Model: fixture/chat")).toBeVisible();
  await expect.element(page.getByText("Main chat history")).toBeVisible();

  const prompt = page.getByRole("textbox", { name: "Prompt" });
  await prompt.fill("**Browser prompt**");
  await page.getByRole("button", { name: "Send" }).click();
  await expect.element(page.getByText("You: **Browser prompt**")).toBeVisible();
  await expect.element(page.getByText("Main streaming")).toBeVisible();
  await page.getByRole("button", { name: "Abort" }).click();
  await expect.element(page.getByText("Run aborted")).toBeVisible();
  await expect.element(page.getByText("Main streaming")).not.toBeInTheDocument();
  await expect.element(prompt).toHaveValue("");
});

test("shows not found for a stale project bookmark over the proxy", async () => {
  history.replaceState(null, "", "/projects/missing");
  mount(() => <App />);
  await expect.element(page.getByText("Project not found.")).toBeVisible();
  await expect.element(page.getByText("Reconnecting…")).not.toBeInTheDocument();
  await expect.element(page.getByRole("textbox", { name: "Prompt" })).not.toBeInTheDocument();
});

test("preserves POST authority and resumes native SSE from the last applied cursor", async () => {
  mount(() => <App />);
  await page.getByRole("link", { name: "Projects" }).click();
  await page.getByRole("link", { name: "First" }).click();
  await expect
    .element(page.getByText("Incompatible timeline data", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Initial snapshot")).toBeVisible();
  await page.getByRole("button", { name: "Abort" }).click();

  await expect.element(page.getByText("Replayed row")).toBeVisible();
  await expect.element(page.getByText("Skipped row")).not.toBeInTheDocument();

  const disconnect = await fetch("/api/__smoke", { method: "POST" });
  expect(disconnect.status).toBe(204);
  await expect.element(page.getByText("Reset snapshot")).toBeVisible();
  await expect.element(page.getByText("Replayed row")).not.toBeInTheDocument();

  const result = await fetch("/api/__smoke");
  expect(result.ok).toBe(true);
  expect(await result.json()).toMatchObject({
    aborts: [{ method: "POST", origin: location.origin, host: location.host }],
    connections: [
      { since: null, lastId: null },
      { since: null, lastId: null },
      { since: "orchestrator:2", lastId: null },
      { since: "orchestrator:3", lastId: null },
    ],
  });
});
