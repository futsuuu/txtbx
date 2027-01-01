import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { get } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import type { ApiKeyAuth, AuthInteraction, OAuthAuth, ProviderAuth } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AuthStatusResponseSchema,
  JsonObjectSchema,
  LoginSessionSchema,
  parseWire,
} from "@txtbx/protocol";
import type { LoginSession } from "@txtbx/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { AuthService } from "../src/auth-service.ts";
import { FileCredentialStore } from "../src/auth.ts";
import { startDaemon } from "../src/daemon.ts";
import { loadInstallationId } from "../src/installation-id.ts";
import { openCliDaemon } from "../src/main.ts";

const MANUAL_CODE = "private-manual-code";
const API_KEY = "private-api-key";
const OAUTH = {
  type: "oauth",
  access: "private-access-token",
  refresh: "private-refresh-token",
  expires: 4_000_000_000_000,
} as const;

const authUrl = { type: "auth_url", url: "https://example.test/login" } as const;
const select = {
  type: "select",
  message: "Choose a login method",
  options: [{ id: "manual", label: "Paste a code", description: "Use the browser" }],
  default: "manual",
} as const;
const manual = { type: "manual_code", message: "Paste a code", placeholder: "code" } as const;
const secret = { type: "secret", message: "Enter key" } as const;

const apiKey: ApiKeyAuth = {
  name: "API key",
  async resolve({ credential }) {
    return credential?.key
      ? { auth: { apiKey: credential.key }, source: "Stored API key" }
      : undefined;
  },
};

function keyLogin(login: NonNullable<ApiKeyAuth["login"]>): ProviderAuth {
  return { apiKey: { ...apiKey, login } };
}

function oauthLogin(login: OAuthAuth["login"]): ProviderAuth {
  return {
    apiKey,
    oauth: {
      name: "Browser login",
      login,
      async refresh() {
        throw new Error("unexpected refresh");
      },
      async toAuth(credential) {
        return { apiKey: credential.access };
      },
    },
  };
}

function provider(id: string, auth: ProviderAuth) {
  return { ...fauxProvider().provider, id, name: `Fake ${id}`, auth };
}

async function openDaemon(onFinish: (cleanup: () => Promise<void>) => void, options = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "txtbx-daemon-auth-"));
  const path = join(stateDirectory, "auth.json");
  const credentials = new FileCredentialStore(path);
  const models = createModels({ credentials });
  const daemon = await startDaemon({
    stateDirectory,
    port: 0,
    async openAuth() {
      return new AuthService(
        models,
        credentials,
        await loadInstallationId(stateDirectory),
        options,
      );
    },
    async openRuntime() {
      throw new Error("auth must not need a project runtime");
    },
    async openMainChat() {
      throw new Error("auth must not need the main chat runtime");
    },
  });
  onFinish(async () => {
    try {
      await daemon.close();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
  return { ...daemon, stateDirectory, path, credentials, models };
}

function post(url: string, body?: object, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function getStatus(url: string, headers: OutgoingHttpHeaders): Promise<number | undefined> {
  // Use HTTP directly: fetch can substitute the URL's Host for the supplied value.
  return new Promise((resolve, reject) => {
    get(url, { headers }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
      response.once("error", reject);
    }).once("error", reject);
  });
}

async function startLogin(url: string, providerId: string, type: LoginSession["type"] = "api_key") {
  return readSession(await post(`${url}/auth/login`, { providerId, type }), 201);
}

async function readSession(response: Response, status = 200) {
  expect(response.status).toBe(status);
  const body = await readPublicBody(response);
  const session = parseWire(LoginSessionSchema, body);
  expect(session).toEqual(body);
  return session;
}

async function readPublicBody(response: Response) {
  const body = await response.text();
  for (const value of [MANUAL_CODE, API_KEY, OAUTH.access, OAUTH.refresh]) {
    expect(body).not.toContain(value);
  }
  return parseWire(JsonObjectSchema, JSON.parse(body));
}

async function expectStatus(request: Promise<Response>, status: number) {
  const response = await request;
  expect(response.status).toBe(status);
  expect(await readPublicBody(response)).toEqual({ error: expect.any(String) });
}

async function readAuth(url: string) {
  const response = await fetch(`${url}/auth`);
  expect(response.status).toBe(200);
  const body = await readPublicBody(response);
  const status = parseWire(AuthStatusResponseSchema, body);
  expect(status).toEqual(body);
  return status;
}

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

async function promptKey(interaction: AuthInteraction) {
  return { type: "api_key", key: await interaction.prompt(secret) } as const;
}

describe("daemon provider auth", () => {
  it("keeps a stable private installation UUID across restarts and repairs malformed IDs", async ({
    onTestFinished,
  }) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "txtbx-daemon-auth-"));
    onTestFinished(() => rm(stateDirectory, { recursive: true, force: true }));
    const path = join(stateDirectory, "installation-id");
    const restart = async () => {
      const daemon = await openCliDaemon(["--port", "0", "--state-dir", stateDirectory]);
      try {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        const id = (await readFile(path, "utf8")).trim();
        expect(id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        return id;
      } finally {
        await daemon.close();
      }
    };
    const id = await restart();
    expect(await restart()).toBe(id);
    await writeFile(path, "not an id\n");
    const repaired = await restart();
    expect(repaired).not.toBe(id);
    expect(await restart()).toBe(repaired);
  });

  it("does not read or delete file-backed credentials in a fake daemon", async ({
    onTestFinished,
  }) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "txtbx-daemon-auth-"));
    onTestFinished(() => rm(stateDirectory, { recursive: true, force: true }));
    const path = join(stateDirectory, "auth.json");
    const contents = JSON.stringify({ saved: { type: "api_key", key: API_KEY } });
    await writeFile(path, contents, { mode: 0o600 });
    const daemon = await openCliDaemon(["--fake", "--port", "0", "--state-dir", stateDirectory]);
    onTestFinished(daemon.close);
    await expectStatus(post(`${daemon.url}/auth/logout`, { providerId: "saved" }), 404);
    expect(await readFile(path, "utf8")).toBe(contents);
    await writeFile(path, "not json\n");
    expect((await readAuth(daemon.url)).providers).toEqual([
      expect.objectContaining({ providerId: "faux" }),
    ]);
  });

  it("lists stored and ambient configuration and swallows provider check failures", async ({
    onTestFinished,
  }) => {
    const { url, models, credentials } = await openDaemon(onTestFinished);
    models.setProvider(provider("saved", keyLogin(promptKey)));
    models.setProvider(
      provider("ambient", {
        apiKey: {
          ...apiKey,
          async resolve() {
            return { auth: { apiKey: API_KEY }, source: "FAKE_AUTH_ENV" };
          },
        },
      }),
    );
    models.setProvider(
      provider("broken", {
        apiKey: {
          ...apiKey,
          async resolve() {
            throw new Error(API_KEY);
          },
        },
      }),
    );
    await credentials.modify("saved", async () => ({ type: "api_key", key: API_KEY }));
    expect((await readAuth(url)).providers).toEqual([
      {
        providerId: "saved",
        name: "Fake saved",
        configured: true,
        methods: [{ type: "api_key", name: "API key", login: true }],
        stored: { type: "api_key" },
        source: "Stored API key",
      },
      {
        providerId: "ambient",
        name: "Fake ambient",
        configured: true,
        methods: [{ type: "api_key", name: "API key", login: false }],
        source: "FAKE_AUTH_ENV",
      },
      {
        providerId: "broken",
        name: "Fake broken",
        configured: false,
        methods: [{ type: "api_key", name: "API key", login: false }],
      },
    ]);
  });

  it("drives login prompts and display events, persists the credential, and logs out", async ({
    onTestFinished,
  }) => {
    const { url, stateDirectory, path, models, credentials } = await openDaemon(onTestFinished);
    const device = {
      type: "device_code",
      userCode: "display-code",
      verificationUri: "https://example.test/verify",
    } as const;
    const info = { type: "info", message: "Use the browser" } as const;
    const progress = { type: "progress", message: "Waiting for sign-in" } as const;
    const browserOptions = vi.fn<(...args: [Parameters<OAuthAuth["login"]>[1]]) => void>();
    models.setProvider(
      provider(
        "demo",
        oauthLogin(async (interaction, options) => {
          browserOptions(options);
          interaction.notify(authUrl);
          const display = { ...device, deviceCode: OAUTH.access };
          interaction.notify(display);
          interaction.notify(info);
          interaction.notify(progress);
          const method = await interaction.prompt(select);
          const code = await interaction.prompt(manual);
          if (method !== "manual" || code !== MANUAL_CODE) {
            throw new Error(`unexpected code: ${code}`);
          }
          return OAUTH;
        }),
      ),
    );

    const started = await startLogin(url, "demo", "oauth");
    const sessionUrl = `${url}/auth/login/${started.id}`;
    expect(started).toMatchObject({ status: "pending", providerId: "demo", type: "oauth" });
    expect(started.events).toEqual([authUrl, device, info, progress]);
    expect(browserOptions).toHaveBeenCalledWith({
      agentName: "txtbx",
      getDeviceId: expect.any(Function),
    });
    expect(browserOptions.mock.calls[0][0]?.getDeviceId?.()).toBe(
      (await readFile(join(stateDirectory, "installation-id"), "utf8")).trim(),
    );
    expect((await readAuth(url)).providers[0]).toMatchObject({
      configured: false,
      loginSessionId: started.id,
      methods: [
        { type: "api_key", name: "API key", login: false },
        { type: "oauth", name: "Browser login", login: true },
      ],
    });
    const first = await readSession(await fetch(sessionUrl));
    expect(first.prompt).toEqual({ ...select, id: "1" });
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "old", value: API_KEY }), 409);
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "1", value: API_KEY }), 400);
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "1", value: 1 }), 400);
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "1" }), 400);
    await readSession(await post(`${sessionUrl}/respond`, { promptId: "1", value: "manual" }));
    await vi.waitFor(async () => {
      expect((await readSession(await fetch(sessionUrl))).prompt).toEqual({ ...manual, id: "2" });
    });
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "2", value: " " }), 400);
    await expectStatus(
      post(`${sessionUrl}/respond`, { promptId: "2", value: `x\u007f${MANUAL_CODE}` }),
      400,
    );
    await readSession(
      await post(`${sessionUrl}/respond`, { promptId: "2", value: ` ${MANUAL_CODE}\n` }),
    );
    await vi.waitFor(async () => {
      const view = await readSession(await fetch(sessionUrl));
      expect(view.status).toBe("completed");
      expect(view.prompt).toBeUndefined();
      expect(view.events).toEqual([info, progress]);
    });
    expect(await credentials.read("demo")).toEqual(OAUTH);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
    const status = (await readAuth(url)).providers[0];
    expect(status).toMatchObject({ stored: { type: "oauth" }, source: "OAuth", configured: true });
    expect(status).not.toHaveProperty("loginSessionId");
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "2", value: MANUAL_CODE }), 409);

    const logout = await post(`${url}/auth/logout`, { providerId: "demo" });
    expect(logout.status).toBe(200);
    expect(await readPublicBody(logout)).toEqual({ providerId: "demo", stored: false });
    expect(await credentials.read("demo")).toBeUndefined();
    expect((await readAuth(url)).providers[0]).not.toHaveProperty("stored");
  });

  it("rejects blank or multiline secrets without replacing a credential and trims valid replies", async ({
    onTestFinished,
  }) => {
    const { url, models, credentials } = await openDaemon(onTestFinished);
    models.setProvider(provider("demo", keyLogin(promptKey)));
    const original = { type: "api_key", key: "original" } as const;
    await credentials.modify("demo", async () => original);
    const started = await startLogin(url, "demo");
    const sessionUrl = `${url}/auth/login/${started.id}`;
    for (const value of ["", " \t\n", `${API_KEY}\nextra`]) {
      await expectStatus(post(`${sessionUrl}/respond`, { promptId: "1", value }), 400);
      expect(await credentials.read("demo")).toEqual(original);
      expect((await readSession(await fetch(sessionUrl))).prompt).toEqual(started.prompt);
    }
    await readSession(
      await post(`${sessionUrl}/respond`, { promptId: "1", value: ` \t${API_KEY}\r\n` }),
    );
    await vi.waitFor(async () => {
      expect((await readSession(await fetch(sessionUrl))).status).toBe("completed");
    });
    expect(await credentials.read("demo")).toEqual({ type: "api_key", key: API_KEY });
  });

  it("checks the origin and browser-facing host of both auth reads", async ({ onTestFinished }) => {
    const { url, models } = await openDaemon(onTestFinished);
    models.setProvider(provider("demo", keyLogin(promptKey)));
    const started = await startLogin(url, "demo");
    for (const path of ["/auth", `/auth/login/${started.id}`]) {
      const endpoint = `${url}${path}`;
      for (const headers of [
        { Origin: "http://foreign.test" },
        { Origin: "http://rebind.test", Host: "rebind.test" },
        { Host: "rebind.test", "Sec-Fetch-Site": "same-origin" },
        { "Sec-Fetch-Site": "cross-site" },
      ]) {
        expect(await getStatus(endpoint, headers)).toBe(403);
      }
      for (const headers of [
        {},
        { Origin: url, "Sec-Fetch-Site": "same-origin" },
        { Host: "localhost:5173", "Sec-Fetch-Site": "same-origin" },
        {
          Host: "localhost:5173",
          Origin: "http://localhost:5173",
          "Sec-Fetch-Site": "same-origin",
        },
      ]) {
        expect(await getStatus(endpoint, headers)).toBe(200);
      }
    }
  });

  it("admits one pending login per provider, handles cancel, and checks write origin", async ({
    onTestFinished,
  }) => {
    const { url, models, credentials } = await openDaemon(onTestFinished);
    const promptRejected = vi.fn();
    models.setProvider(
      provider(
        "one",
        keyLogin(async (interaction) => {
          try {
            return await promptKey(interaction);
          } catch (error) {
            promptRejected(interaction.signal.aborted);
            throw error;
          }
        }),
      ),
    );
    models.setProvider(provider("two", keyLogin(promptKey)));
    const foreign = { Origin: "http://foreign.test" };
    await expectStatus(
      post(`${url}/auth/login`, { providerId: "one", type: "api_key" }, foreign),
      403,
    );
    const first = await startLogin(url, "one");
    const second = await startLogin(url, "two");
    const sessionUrl = `${url}/auth/login/${first.id}`;
    expect(first.prompt).toEqual({ ...secret, id: "1" });
    expect(second.status).toBe("pending");
    await expectStatus(post(`${url}/auth/login`, { providerId: "one", type: "api_key" }), 409);
    await expectStatus(post(`${url}/auth/logout`, { providerId: "one" }), 409);
    await expectStatus(post(`${url}/auth/login`, { providerId: "one", type: "oauth" }), 400);
    await expectStatus(post(`${url}/auth/login`, { providerId: "missing", type: "api_key" }), 404);
    await expectStatus(post(`${url}/auth/logout`, { providerId: "missing" }), 404);
    await expectStatus(fetch(`${url}/auth/login/missing`), 404);
    await expectStatus(post(`${url}/auth/login/missing/cancel`), 404);
    await expectStatus(
      post(`${sessionUrl}/respond`, { promptId: "1", value: API_KEY }, foreign),
      403,
    );
    await expectStatus(post(`${sessionUrl}/cancel`, undefined, foreign), 403);
    await expectStatus(post(`${url}/auth/logout`, { providerId: "two" }, foreign), 403);

    const cancelled = await readSession(await post(`${sessionUrl}/cancel`));
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.prompt).toBeUndefined();
    expect(promptRejected).toHaveBeenCalledWith(true);
    expect(await readSession(await post(`${sessionUrl}/cancel`))).toEqual(cancelled);
    expect(await credentials.list()).toEqual([]);
    expect((await startLogin(url, "one")).id).not.toBe(first.id);

    await credentials.modify("removed", async () => ({ type: "api_key", key: API_KEY }));
    const logout = await post(`${url}/auth/logout`, { providerId: "removed" });
    expect(logout.status).toBe(200);
    expect(await readPublicBody(logout)).toEqual({ providerId: "removed", stored: false });
    expect(await credentials.read("removed")).toBeUndefined();
  });

  it("expires, aborts, and eventually purges timed-out sessions", async ({ onTestFinished }) => {
    const { url, models } = await openDaemon(onTestFinished, { timeoutMs: 50, retentionMs: 500 });
    const aborted = vi.fn();
    models.setProvider(
      provider(
        "demo",
        keyLogin((interaction) => {
          interaction.signal.addEventListener("abort", aborted, { once: true });
          return promptKey(interaction);
        }),
      ),
    );
    const started = await startLogin(url, "demo");
    const sessionUrl = `${url}/auth/login/${started.id}`;
    const expired = await vi.waitFor(async () => {
      const view = await readSession(await fetch(sessionUrl));
      expect(view.status).toBe("expired");
      return view;
    });
    expect(expired.prompt).toBeUndefined();
    expect(aborted).toHaveBeenCalledOnce();
    await vi.waitFor(() => expectStatus(fetch(sessionUrl), 404));
  });

  it("clears a prompt aborted by an out-of-band callback without failing login", async ({
    onTestFinished,
  }) => {
    const { url, models } = await openDaemon(onTestFinished);
    const callback = latch();
    const persist = latch();
    const rejected = vi.fn();
    models.setProvider(
      provider(
        "demo",
        oauthLogin(async (interaction) => {
          const prompt = new AbortController();
          const input = interaction.prompt({ ...manual, signal: prompt.signal });
          void input.catch(rejected);
          try {
            await Promise.race([input, callback.promise]);
          } finally {
            prompt.abort();
          }
          await persist.promise;
          return OAUTH;
        }),
      ),
    );
    const started = await startLogin(url, "demo", "oauth");
    const sessionUrl = `${url}/auth/login/${started.id}`;
    expect(started.prompt).toEqual({ ...manual, id: "1" });
    callback.resolve();
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(new Error("prompt aborted")));
    const waiting = await readSession(await fetch(sessionUrl));
    expect(waiting.status).toBe("pending");
    expect(waiting.prompt).toBeUndefined();
    await expectStatus(post(`${sessionUrl}/respond`, { promptId: "1", value: MANUAL_CODE }), 409);
    persist.resolve();
    await vi.waitFor(async () =>
      expect((await readSession(await fetch(sessionUrl))).status).toBe("completed"),
    );
  });

  it("bounds events and does not expose or log provider and store errors", async ({
    onTestFinished,
  }) => {
    const { url, models, credentials } = await openDaemon(onTestFinished);
    const log = vi.spyOn(console, "error");
    onTestFinished(() => log.mockRestore());
    models.setProvider(
      provider(
        "demo",
        keyLogin(async (interaction) => {
          for (let index = 0; index < 25; index++) {
            interaction.notify({ type: "progress", message: `Step ${index}` });
          }
          const key = await interaction.prompt(secret);
          throw new Error(`invalid key: ${key}`);
        }),
      ),
    );
    const started = await startLogin(url, "demo");
    expect(started.events).toHaveLength(20);
    expect(started.events[0]).toEqual({ type: "progress", message: "Step 5" });
    const sessionUrl = `${url}/auth/login/${started.id}`;
    await readSession(await post(`${sessionUrl}/respond`, { promptId: "1", value: API_KEY }));
    await vi.waitFor(async () => {
      expect(await readSession(await fetch(sessionUrl))).toMatchObject({
        status: "failed",
        error: "login failed",
      });
    });
    vi.spyOn(credentials, "delete").mockRejectedValueOnce(new Error(API_KEY));
    await expectStatus(post(`${url}/auth/logout`, { providerId: "demo" }), 500);
    expect(log).not.toHaveBeenCalled();
  });

  it("drains a login write already holding the credential lock on shutdown", async ({
    onTestFinished,
  }) => {
    const { url, path, models, credentials, close } = await openDaemon(onTestFinished);
    models.setProvider(provider("demo", keyLogin(promptKey)));
    const startedWrite = latch();
    const allowWrite = latch();
    const modify = credentials.modify.bind(credentials);
    vi.spyOn(credentials, "modify").mockImplementation((providerId, fn, options) =>
      modify(
        providerId,
        async (current) => {
          const next = await fn(current);
          startedWrite.resolve();
          await allowWrite.promise;
          return next;
        },
        options,
      ),
    );
    const started = await startLogin(url, "demo");
    await readSession(
      await post(`${url}/auth/login/${started.id}/respond`, { promptId: "1", value: API_KEY }),
    );
    await startedWrite.promise;
    const closed = vi.fn();
    const closing = close().then(closed);
    try {
      await delay(30);
      expect(closed).not.toHaveBeenCalled();
      expect((await stat(`${path}.lock`)).isFile()).toBe(true);
    } finally {
      allowWrite.resolve();
      await closing;
    }
    expect(await credentials.read("demo")).toEqual({ type: "api_key", key: API_KEY });
    await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("aborts pending prompts on shutdown and bounds the wait for a stuck login", async ({
    onTestFinished,
  }) => {
    const { url, models, close, credentials } = await openDaemon(onTestFinished, {
      closeTimeoutMs: 25,
    });
    const stopped = vi.fn();
    models.setProvider(provider("demo", keyLogin(promptKey)));
    // Models normally races the provider's login against abort. Stall the call
    // itself to exercise AuthService's separate shutdown deadline.
    vi.spyOn(models, "login").mockImplementation(async (_providerId, _type, interaction) => {
      try {
        await interaction.prompt(secret);
      } catch {
        stopped(interaction.signal?.aborted);
      }
      return new Promise(() => {});
    });
    expect((await startLogin(url, "demo")).prompt).toBeDefined();
    expect(
      await Promise.race([close().then(() => "closed"), delay(1000, "timeout", { ref: false })]),
    ).toBe("closed");
    expect(stopped).toHaveBeenCalledWith(true);
    expect(await credentials.list()).toEqual([]);
  });
});
