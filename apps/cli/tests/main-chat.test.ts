import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  EMPTY_LEDGER,
  JsonValueSchema,
  ListProjectsResponseSchema,
  ListRequestsResponseSchema,
  parseWire,
  ProjectRecordSchema,
  RequestRecordSchema,
  TimelinePageSchema,
  TxtbxInspectionSchema,
  TxtbxRunResultSchema,
} from "@txtbx/protocol";
import {
  DEMO_MODEL,
  openMainChatRuntime,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type { Storage, TxtbxConversation, TxtbxRuntime } from "@txtbx/runtime-pi";
import { expect, it, vi } from "vite-plus/test";
import { startDaemon } from "../src/daemon.ts";

it("registers a project and routes a request to its busy orchestrator through main chat", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, getRuntime } = await start();
  const root = join(directory, "target");
  const alias = join(directory, "alias");
  const otherRoot = join(directory, "other");
  await Promise.all([mkdir(root), mkdir(otherRoot)]);
  await symlink(root, alias, "dir");
  const other = await registerProject(daemon.url, "Existing", otherRoot);
  const mainUrl = `${daemon.url}/main`;

  let createdProjectId = "";
  main.setResponses([
    call("create_project", { name: "  Target  ", root: alias }),
    (transcript) => {
      const created = parseWire(
        ProjectRecordSchema,
        JSON.parse(resultText(transcript, "create_project")),
      );
      expect(created).toMatchObject({ name: "Target", root });
      createdProjectId = created.id;
      return call("list_projects");
    },
    async (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_projects"))).toEqual(
        parseWire(ListProjectsResponseSchema, await getJson(`${daemon.url}/projects`)),
      );
      return fauxAssistantMessage("Project registered");
    },
  ]);
  expect(await run(mainUrl, { prompt: "Register the target workspace" })).toMatchObject({
    status: "done",
    answer: "Project registered",
  });
  const targetUrl = `${daemon.url}/projects/${createdProjectId}`;
  await expect(
    access(join(directory, "state", "projects", `${createdProjectId}.sqlite`)),
  ).rejects.toMatchObject({ code: "ENOENT" });

  const { promise: started, resolve: projectStarted } = latch();
  const { promise: finish, resolve: finishProject } = latch();
  const notices: Array<unknown> = [];
  project.setResponses([
    async () => {
      projectStarted();
      await finish;
      return fauxAssistantMessage("First project turn complete");
    },
    ({ messages }) => {
      notices.push(messages.at(-1));
      return fauxAssistantMessage("Read the request notice");
    },
  ]);
  const busy = run(targetUrl, { prompt: "Keep working in the project" });
  try {
    await started;
    const title = "Export the summary";
    const description = "Include the totals";
    main.setResponses([
      call("create_request", { projectId: createdProjectId, title, description }),
      (transcript) => {
        expect(JSON.parse(resultText(transcript, "create_request"))).toMatchObject({
          title,
          description,
          status: "open",
        });
        return call("list_requests", { projectId: createdProjectId });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, "list_requests"))).toEqual([
          JSON.parse(resultText(transcript, "create_request")),
        ]);
        return fauxAssistantMessage("Request routed");
      },
    ]);
    expect(await run(mainUrl, { prompt: "File the export request in Target" })).toEqual({
      status: "done",
      answer: "Request routed",
      ledger: EMPTY_LEDGER,
      surfaces: {},
    });
    const [record] = parseWire(ListRequestsResponseSchema, await getJson(`${targetUrl}/requests`));
    expect(record).toMatchObject({ title, description, status: "open" });
    expect(await getJson(`${daemon.url}/projects/${other.id}/requests`)).toEqual([]);
    const target = getRuntime(createdProjectId);
    const notice = `New txtbx request: ${record.id}. Use list_requests to read it.`;
    expect(await target.runState()).toEqual({ active: true, queued: 1 });
    const timeline = parseWire(TimelinePageSchema, await getJson(`${targetUrl}/timeline`));
    expect(timeline.events.map(({ item }) => item)).toContainEqual({
      type: "request",
      itemId: record.id,
      record,
    });
    expect(notices).toEqual([]);
    finishProject();
    await target.waitForIdle();
    expect(notices).toMatchObject([{ role: "user", content: notice }]);
  } finally {
    finishProject();
    await busy;
  }
});

it("returns registry validation and duplicate-root failures as create_project tool errors", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main } = await start();
  const root = join(directory, "registered");
  await mkdir(root);
  const project = await registerProject(daemon.url, "Already there", root);
  main.setResponses([
    call("create_project", { name: "Missing", root: join(directory, "missing") }),
    (transcript) => {
      expect(resultText(transcript, "create_project", true)).toContain(
        "must be an existing directory",
      );
      return call("create_project", { name: "Duplicate", root });
    },
    (transcript) => {
      expect(resultText(transcript, "create_project", true)).toContain("already registered");
      return call("create_project", { name: " ", root });
    },
    (transcript) => {
      expect(resultText(transcript, "create_project", true)).toContain(
        "requires a nonempty name and root",
      );
      return fauxAssistantMessage("Registration failed as expected");
    },
  ]);
  expect(await run(`${daemon.url}/main`, { prompt: "Try invalid registrations" })).toMatchObject({
    status: "done",
    answer: "Registration failed as expected",
  });
  expect(await getJson(`${daemon.url}/projects`)).toEqual([project]);
});

it.for(["list_requests", "create_request"])(
  "returns an unknown project as a %s tool error",
  async (tool, { onTestFinished }) => {
    const { start } = await mainChatFixture(onTestFinished);
    const { daemon, main } = await start();
    const projectId = "missing";
    main.setResponses([
      call(tool, tool === "list_requests" ? { projectId } : { projectId, title: "No target" }),
      (transcript) => {
        expect(resultText(transcript, tool, true)).toContain(`unknown project: ${projectId}`);
        return fauxAssistantMessage("No such project");
      },
    ]);
    expect(await run(`${daemon.url}/main`, { prompt: "Try an unknown project" })).toMatchObject({
      status: "done",
      answer: "No such project",
    });
  },
);

it("recovers a queued main-chat prompt on startup before any HTTP access", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const original = await start({ tokensPerSecond: 300 });
  const originalUrl = `${original.daemon.url}/main`;
  original.main.setResponses([
    fauxAssistantMessage("First answer"),
    fauxAssistantMessage("word ".repeat(6000)),
  ]);
  expect(await run(originalUrl, { prompt: "First prompt" })).toMatchObject({
    answer: "First answer",
  });
  const originalRuntime = original.getMain();
  const initial = await originalRuntime.inspect();
  const firstPage = await originalRuntime.timeline.page();
  expect(initial.cwd).toBe(join(directory, "state"));
  await access(join(initial.cwd, "main.sqlite"));

  const active = run(originalUrl, { prompt: "Active at shutdown" }).catch(() => undefined);
  await expect.poll(() => originalRuntime.runState()).toEqual({ active: true, queued: 0 });
  const queuedInput = { prompt: "Queued at shutdown", requestId: "queued" };
  const queued = run(originalUrl, queuedInput).catch(() => undefined);
  await expect.poll(() => originalRuntime.runState()).toEqual({ active: true, queued: 1 });
  await original.daemon.close();
  await Promise.all([active, queued]);

  const { promise: resumed, resolve: queueResumed } = latch();
  const restarted = await start({
    beforeListen(main) {
      main.setResponses([
        fauxAssistantMessage("Recovered active turn"),
        ({ messages }) => {
          expect(messages.at(-1)).toMatchObject({ role: "user", content: queuedInput.prompt });
          queueResumed();
          return fauxAssistantMessage("Recovered queued turn");
        },
      ]);
    },
  });
  await resumed;
  await restarted.getMain().waitForIdle();
  const restartedUrl = `${restarted.daemon.url}/main`;
  const snapshot = parseWire(TxtbxInspectionSchema, await getJson(`${restartedUrl}/snapshot`));
  expect(snapshot.rootConversationId).toBe(initial.rootConversationId);
  const history = await restarted.getMain().timeline.page();
  expect(history?.events.slice(0, firstPage?.events.length)).toEqual(firstPage?.events);
  expect(
    history?.events.filter(({ item }) => item.type === "user.prompt").map(({ item }) => item),
  ).toMatchObject([
    { text: "First prompt" },
    { text: "Active at shutdown" },
    { text: "Queued at shutdown" },
  ]);
  expect(await run(restartedUrl, queuedInput)).toMatchObject({
    status: "done",
    answer: "Recovered queued turn",
  });
  expect((await post(`${restartedUrl}/run`, { ...queuedInput, prompt: "Changed" })).status).toBe(
    409,
  );
  expect(await restarted.getMain().timeline.page()).toEqual(history);
});

it("replays an interrupted main-chat create_request without another project record or notice", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const root = join(directory, "project");
  await mkdir(root);
  const original = await start({ openMainStorage: interruptToolResults });
  const project = await registerProject(original.daemon.url, "Project", root);
  original.project.setResponses([fauxAssistantMessage("Notice received")]);
  const title = "Send once";
  original.main.setResponses([call("create_request", { projectId: project.id, title })]);
  await getJson(`${original.daemon.url}/main/snapshot`);
  const input = { prompt: "Send a request", requestId: "send-once" };
  const runtime = original.getMain();
  await expect(runtime.run(input.prompt, { requestId: input.requestId })).rejects.toThrow();
  expect(await runtime.harness.closed).toMatchObject({ kind: "failed" });
  const target = original.getRuntime(project.id);
  await target.waitForIdle();
  const [record] = await target.listRequests();
  expect(record).toMatchObject({ title, status: "open" });
  await original.daemon.close();

  const restarted = await start({
    beforeListen(main) {
      main.setResponses([
        (transcript) => {
          expect(
            parseWire(RequestRecordSchema, JSON.parse(resultText(transcript, "create_request"))),
          ).toEqual(record);
          return fauxAssistantMessage("Already routed");
        },
      ]);
    },
  });
  expect(await run(`${restarted.daemon.url}/main`, input)).toMatchObject({
    status: "done",
    answer: "Already routed",
  });
  const reopened = restarted.getRuntime(project.id);
  expect(await reopened.listRequests()).toEqual([record]);
  expect((await reopened.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
    "request",
    "orchestrator.message",
  ]);
  const { messages } = await reopened.root.context(BACKGROUND_CONTEXT);
  expect(messages.filter(({ role }) => role === "user")).toMatchObject([
    { content: `New txtbx request: ${record.id}. Use list_requests to read it.` },
  ]);
});

it("does not replay an interrupted create_project against a changed symlink", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const original = await start({ openMainStorage: interruptToolResults });
  const root = join(directory, "project");
  const otherRoot = join(directory, "new-target");
  const alias = join(directory, "alias");
  await Promise.all([mkdir(root), mkdir(otherRoot)]);
  await symlink(root, alias, "dir");
  original.main.setResponses([call("create_project", { name: "Project", root: alias })]);
  await getJson(`${original.daemon.url}/main/snapshot`);
  const input = { prompt: "Register the project", requestId: "register-once" };
  await expect(
    original.getMain().run(input.prompt, { requestId: input.requestId }),
  ).rejects.toThrow();
  const registered = await getJson(`${original.daemon.url}/projects`);
  expect(registered).toMatchObject([{ name: "Project", root }]);
  await original.daemon.close();
  await unlink(alias);
  await symlink(otherRoot, alias, "dir");

  const restarted = await start({
    beforeListen(main) {
      main.setResponses([
        (transcript) => {
          expect(resultText(transcript, "create_project", true)).toContain("interrupted");
          return call("list_projects");
        },
        (transcript) => {
          expect(JSON.parse(resultText(transcript, "list_projects"))).toEqual(registered);
          return fauxAssistantMessage("Already registered");
        },
      ]);
    },
  });
  expect(await run(`${restarted.daemon.url}/main`, input)).toMatchObject({
    status: "done",
    answer: "Already registered",
  });
  expect(await getJson(`${restarted.daemon.url}/projects`)).toEqual(registered);
});

async function interruptToolResults(databasePath: string) {
  const storage = await openNodeSqliteStorage(databasePath);
  const commit = storage.commit.bind(storage);
  vi.spyOn(storage, "commit").mockImplementation(async (batches, receive, context) => {
    if (
      batches.some((batch) =>
        batch.some(
          (write) => write.type === "entry" && write.value.model?.[0]?.role === "toolResult",
        ),
      )
    ) {
      throw new Error("interrupted before recording tool result");
    }
    return commit(batches, receive, context);
  });
  return storage;
}

async function mainChatFixture(onFinish: (cleanup: () => Promise<void>) => void) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "txtbx-main-chat-")));
  onFinish(() => rm(directory, { recursive: true, force: true }));
  const stateDirectory = join(directory, "state");
  return { directory, start };

  async function start(
    options: {
      tokensPerSecond?: number;
      beforeListen?: (main: ReturnType<typeof fauxProvider>) => void;
      openMainStorage?: (databasePath: string) => Promise<Storage>;
    } = {},
  ) {
    const main = fauxProvider({
      provider: DEMO_MODEL.provider,
      models: [{ id: DEMO_MODEL.modelId, name: "Main chat" }],
      ...(options.tokensPerSecond === undefined
        ? {}
        : { tokensPerSecond: options.tokensPerSecond }),
    });
    const project = fauxProvider({
      provider: DEMO_MODEL.provider,
      models: [{ id: DEMO_MODEL.modelId, name: "Project" }],
    });
    const mainModels = createModels();
    mainModels.setProvider(main.provider);
    const projectModels = createModels();
    projectModels.setProvider(project.provider);
    options.beforeListen?.(main);
    const runtimes = new Map<string, TxtbxRuntime>();
    let mainRuntime: TxtbxConversation | undefined;
    const daemon = await startDaemon({
      stateDirectory,
      port: 0,
      shutdownGraceMs: 50,
      async openRuntime(record, databasePath) {
        await mkdir(dirname(databasePath), { recursive: true });
        const runtime = await openTxtbxRuntime({
          storage: await openNodeSqliteStorage(databasePath),
          cwd: record.root,
          models: projectModels,
          orchestratorModel: DEMO_MODEL,
          resume: "on_run",
        });
        runtimes.set(record.id, runtime);
        return runtime;
      },
      async openMainChat(databasePath, projects) {
        mainRuntime = await openMainChatRuntime(
          {
            storage: await (options.openMainStorage ?? openNodeSqliteStorage)(databasePath),
            cwd: dirname(databasePath),
            models: mainModels,
            orchestratorModel: DEMO_MODEL,
          },
          projects,
        );
        return mainRuntime;
      },
    });
    onFinish(daemon.close);
    return { daemon, main, project, getMain, getRuntime };

    function getMain() {
      assert(mainRuntime !== undefined, "main chat runtime was not opened");
      return mainRuntime;
    }

    function getRuntime(projectId: string) {
      const runtime = runtimes.get(projectId);
      assert(runtime !== undefined, `project ${projectId} runtime was not opened`);
      return runtime;
    }
  }
}

function call(name: string, args: Parameters<typeof fauxToolCall>[1] = {}) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function resultText(
  { messages }: { messages: ReadonlyArray<Message> },
  name: string,
  isError = false,
) {
  const result = messages.findLast(
    (message) => message.role === "toolResult" && message.toolName === name,
  );
  assert(result?.role === "toolResult", `Missing ${name} tool result`);
  expect(result.isError).toBe(isError);
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function post(url: string, body: object) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function run(url: string, input: { prompt: string; requestId?: string }) {
  const response = await post(`${url}/run`, input);
  expect(response.status).toBe(200);
  return parseWire(TxtbxRunResultSchema, await response.json());
}

async function registerProject(daemonUrl: string, name: string, root: string) {
  const response = await post(`${daemonUrl}/projects`, { name, root });
  expect(response.status).toBe(201);
  return parseWire(ProjectRecordSchema, await response.json());
}

async function getJson(url: string) {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  return parseWire(JsonValueSchema, await response.json());
}

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}
