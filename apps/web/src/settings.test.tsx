import type { LoginSession, ProjectRecord, ProviderAuthStatus } from "@txtbx/protocol";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, findButton, mount } from "../tests/dom.ts";
import { App } from "./app.tsx";

const provider: ProviderAuthStatus = {
  providerId: "fixture",
  name: "Fixture provider",
  configured: false,
  methods: [
    { type: "api_key", name: "API key", login: true },
    { type: "oauth", name: "OAuth", login: true },
    { type: "api_key", name: "Not interactive", login: false },
  ],
};
const session: LoginSession = {
  id: "login/test",
  providerId: provider.providerId,
  type: "api_key",
  status: "pending",
  createdAt: "2026-12-28T00:00:00.000Z",
  expiresAt: "2026-12-28T00:10:00.000Z",
  events: [],
};
const pollPath = "/api/auth/login/login%2Ftest";
const secretPrompt = { id: "1", type: "secret", message: "Enter your API key" } as const;
const credential = "test-credential-do-not-render";

beforeEach(() => {
  history.replaceState(null, "", "/settings");
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("sets up an API key, preserves input while polling, and refreshes status on login and logout", async () => {
  const waiting = Promise.withResolvers<Response>();
  const fetch = mockFetch()
    .mockResolvedValueOnce(status({ ...provider, credential }))
    .mockResolvedValueOnce(Response.json(session, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ ...session, prompt: secretPrompt }))
    .mockResolvedValueOnce(Response.json({ ...session, prompt: secretPrompt }))
    .mockReturnValueOnce(waiting.promise)
    .mockResolvedValueOnce(Response.json({ ...session, status: "completed" }))
    .mockResolvedValueOnce(status({ ...provider, configured: true, stored: { type: "api_key" } }))
    .mockResolvedValueOnce(Response.json({ providerId: provider.providerId, stored: false }))
    .mockResolvedValueOnce(status({ ...provider, configured: true, source: "FIXTURE_API_KEY" }));
  const container = mount(() => <App />);

  await visible(container, "Not configured");
  expect(findButton(container, "Set up Not interactive")).toBeUndefined();
  expect(findButton(container, "Log out")).toBeUndefined();
  expect(container.innerHTML).not.toContain(credential);
  button(container, "Set up API key").click();
  await visible(container, "Login in progress");
  expect(fetch.mock.calls[1]).toEqual([
    "/api/auth/login",
    postOptions({ providerId: provider.providerId, type: "api_key" }),
  ]);

  await tick();
  const field = container.querySelector("input")!;
  expect(field.type).toBe("password");
  expect(field.autocomplete).toBe("off");
  enterValue(field, credential);
  await tick();
  expect(container.querySelector("input")).toBe(field);
  expect(field.value).toBe(credential);
  button(container, "Continue").click();
  expect(field.value).toBe("");
  expect(fetch.mock.calls[4]).toEqual([
    `${pollPath}/respond`,
    postOptions({ promptId: secretPrompt.id, value: credential }),
  ]);
  waiting.resolve(Response.json(session));
  await vi.waitFor(() => expect(container.querySelector("input")).toBeNull());
  await tick();
  await visible(container, "Login completed.");
  await visible(container, "Saved API key");
  expect(container.innerHTML).not.toContain(credential);
  expect(fetch.mock.calls[6][0]).toBe("/api/auth");

  button(container, "Log out").click();
  await visible(container, "Configured — FIXTURE_API_KEY");
  expect(findButton(container, "Log out")).toBeUndefined();
  expect(fetch.mock.calls[7]).toEqual([
    "/api/auth/logout",
    postOptions({ providerId: provider.providerId }),
  ]);
});

test("resumes an OAuth login, renders safe instructions, and discards a poll overtaken by cancellation", async () => {
  const stale = Promise.withResolvers<Response>();
  const oauth: LoginSession = {
    ...session,
    type: "oauth",
    prompt: { id: "code", type: "manual_code", message: "Paste your verification response" },
    events: [
      { type: "auth_url", url: "https://provider.example/login", instructions: "Sign in first" },
      {
        type: "device_code",
        userCode: "TEST-123",
        verificationUri: "https://provider.example/device",
      },
      { type: "info", message: "Help", links: [{ url: "javascript:void(0)", label: "Unsafe" }] },
      { type: "progress", message: "Waiting for provider" },
    ],
  };
  const fetch = mockFetch()
    .mockResolvedValueOnce(status({ ...provider, loginSessionId: session.id }))
    .mockResolvedValueOnce(Response.json(oauth))
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(Response.json({ ...session, type: "oauth", status: "cancelled" }))
    .mockResolvedValueOnce(status(provider));
  const container = mount(() => <App />);
  await visible(container, "Login in progress");
  expect(button(container, "Set up OAuth").disabled).toBe(true);
  await tick();
  expect(container.querySelector("input")?.type).toBe("password");
  expect(
    container.querySelector('a[href="https://provider.example/login"]')?.getAttribute("rel"),
  ).toBe("noopener noreferrer");
  expect(
    container.querySelector('a[href="https://provider.example/device"]')?.getAttribute("target"),
  ).toBe("_blank");
  expect(container.textContent).toContain("TEST-123");
  expect(container.textContent).toContain("Waiting for provider");
  expect(container.textContent).not.toContain("Unsafe");

  await tick();
  expect(fetch.mock.calls[2][0]).toBe(pollPath);
  button(container, "Cancel login").click();
  await visible(container, "Login cancelled.");
  expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
  expect(fetch.mock.calls[3]).toEqual([
    `${pollPath}/cancel`,
    { method: "POST", signal: expect.any(AbortSignal) },
  ]);
  stale.resolve(Response.json(oauth));
  await tick();
  expect(container.querySelector("input")).toBeNull();
  expect(container.textContent).not.toContain("TEST-123");
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("clears a failed manual OAuth response when the next poll confirms completion", async () => {
  const oauth: LoginSession = { ...session, type: "oauth" };
  const configured: ProviderAuthStatus = {
    ...provider,
    configured: true,
    stored: { type: "oauth" },
  };
  const fetch = mockFetch()
    .mockResolvedValueOnce(status({ ...provider, loginSessionId: oauth.id }))
    .mockResolvedValueOnce(
      Response.json({
        ...oauth,
        prompt: { id: "code", type: "manual_code", message: "Paste the code" },
      }),
    )
    .mockResolvedValueOnce(Response.json({ error: "Login already finished" }, { status: 409 }))
    .mockResolvedValueOnce(status(configured))
    .mockResolvedValueOnce(Response.json({ ...oauth, status: "completed" }))
    .mockResolvedValueOnce(status(configured));
  const container = mount(() => <App />);
  await visible(container, "Login in progress");
  await tick();
  enterValue(container.querySelector("input")!, "verification-response");
  button(container, "Continue").click();
  await visible(container, "Could not submit login response.");
  expect(fetch.mock.calls[2][0]).toBe(`${pollPath}/respond`);

  await tick();
  await visible(container, "Login completed.");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(fetch.mock.calls[4][0]).toBe(pollPath);
});

test("submits a select option ID and does not show response errors or poll after leaving settings", async () => {
  const fetch = mockFetch()
    .mockResolvedValueOnce(status({ ...provider, loginSessionId: session.id }))
    .mockResolvedValueOnce(
      Response.json({
        ...session,
        prompt: {
          id: "choice",
          type: "select",
          message: "Choose a tenant",
          default: "beta",
          options: [
            { id: "alpha", label: "Alpha" },
            { id: "beta", label: "Beta" },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ error: credential }, { status: 409 }))
    .mockResolvedValueOnce(status({ ...provider, loginSessionId: session.id }))
    .mockResolvedValueOnce(Response.json([] satisfies Array<ProjectRecord>));
  const container = mount(() => <App />);
  await visible(container, "Login in progress");
  await tick();
  const select = container.querySelector("select")!;
  expect(select.value).toBe("beta");
  select.value = "alpha";
  button(container, "Continue").click();
  await visible(container, "Could not submit login response.");
  expect(container.textContent).not.toContain(credential);
  expect(fetch.mock.calls[2]).toEqual([
    `${pollPath}/respond`,
    postOptions({ promptId: "choice", value: "alpha" }),
  ]);
  container.querySelector<HTMLAnchorElement>('a[href="/projects"]')!.click();
  await visible(container, "No projects");
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/auth",
    pollPath,
    `${pollPath}/respond`,
    "/api/auth",
    "/api/projects",
  ]);
});

test("retries polling errors and releases the provider when a session is gone", async () => {
  const fetch = mockFetch()
    .mockResolvedValueOnce(status({ ...provider, loginSessionId: session.id }))
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce(Response.json({ error: "unknown login session" }, { status: 404 }))
    .mockResolvedValueOnce(status(provider));
  const container = mount(() => <App />);
  await visible(container, "Login in progress");
  await tick();
  await visible(container, "Could not check login status. Retrying…");
  await tick();
  await visible(container, "Login session is no longer available.");
  expect(button(container, "Set up API key").disabled).toBe(false);
  expect(findButton(container, "Cancel login")).toBeUndefined();
  await tick();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/auth",
    pollPath,
    pollPath,
    "/api/auth",
  ]);
});

function mockFetch() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function status(provider: ProviderAuthStatus & { credential?: string }) {
  return Response.json({ providers: [provider] });
}

function postOptions(body: Record<string, string>) {
  return {
    method: "POST",
    signal: expect.any(AbortSignal),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function visible(container: HTMLElement, text: string) {
  await vi.waitFor(() => {
    flush();
    expect(container.textContent).toContain(text);
  });
}

async function tick() {
  await vi.advanceTimersByTimeAsync(1000);
  flush();
}
