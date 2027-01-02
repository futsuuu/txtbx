import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  EMPTY_LEDGER,
  JsonValueSchema,
  ListProjectsResponseSchema,
  ListInboxResponseSchema,
  parseWire,
  ProjectRecordSchema,
  InboxItemSchema,
  TaskRecordSchema,
  TimelineEventSchema,
  TimelinePageSchema,
  TimelineSnapshotSchema,
  TxtbxInspectionSchema,
  TxtbxRunResultSchema,
} from "@txtbx/protocol";
import {
  DEMO_MODEL,
  openMainChatRuntime,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type {
  MainChatProjects,
  MainInboxPort,
  Storage,
  TxtbxMainChatRuntime,
  TxtbxRuntime,
} from "@txtbx/runtime-pi";
import { expect, it, vi } from "vite-plus/test";
import type { MockInstance } from "vite-plus/test";
import { startDaemon } from "../src/daemon.ts";
import { openEvents } from "./fixtures/events.ts";

const runCli = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open) };
});

it("registers a project and routes a proposal to its busy orchestrator through main chat", async ({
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
      return fauxAssistantMessage("Read the inbox notice");
    },
  ]);
  const busy = run(targetUrl, { prompt: "Keep working in the project" });
  try {
    await started;
    const title = "Export the summary";
    const body = "Include the totals";
    main.setResponses([
      call("send_to_project", { projectId: createdProjectId, type: "proposal", title, body }),
      (transcript) => {
        expect(JSON.parse(resultText(transcript, "send_to_project"))).toMatchObject({
          title,
          body,
          type: "proposal",
          status: "open",
        });
        return call("list_project_inbox", { projectId: createdProjectId });
      },
      (transcript) => {
        expect(JSON.parse(resultText(transcript, "list_project_inbox"))).toEqual([
          JSON.parse(resultText(transcript, "send_to_project")),
        ]);
        return fauxAssistantMessage("Proposal routed");
      },
    ]);
    expect(await run(mainUrl, { prompt: "Send the export proposal in Target" })).toEqual({
      status: "done",
      answer: "Proposal routed",
      ledger: EMPTY_LEDGER,
      surfaces: {},
    });
    const [record] = parseWire(ListInboxResponseSchema, await getJson(`${targetUrl}/inbox`));
    expect(record).toMatchObject({ type: "proposal", title, body, status: "open" });
    expect(await getJson(`${daemon.url}/projects/${other.id}/inbox`)).toEqual([]);
    const target = getRuntime(createdProjectId);
    const notice = `New txtbx inbox item: ${record.id}. Use list_inbox to read it.`;
    expect(await target.runState()).toEqual({ active: true, queued: 1 });
    const timeline = parseWire(TimelinePageSchema, await getJson(`${targetUrl}/timeline`));
    expect(timeline.events.map(({ item }) => item)).toContainEqual({
      type: "inbox.item",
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

it("reads inbox and task progress from only the requested project without changing it", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, worker, getMain, getRuntime } = await start();
  const root = join(directory, "target");
  const otherRoot = join(directory, "other");
  await Promise.all([mkdir(root), mkdir(otherRoot)]);
  const target = await registerProject(daemon.url, "Target", root);
  const other = await registerProject(daemon.url, "Other", otherRoot);
  const targetUrl = `${daemon.url}/projects/${target.id}`;

  project.setResponses([fauxAssistantMessage("Instruction received")]);
  const response = await post(`${targetUrl}/inbox`, { type: "instruction", title: "Check totals" });
  expect(response.status).toBe(201);
  const inboxItem = parseWire(InboxItemSchema, await response.json());
  const runtime = getRuntime(target.id);
  await runtime.waitForIdle();

  const report = {
    status: "completed",
    summary: "The totals match",
    evidence: [],
    artifacts: [],
    uncertainties: [],
  };
  worker.setResponses([fauxAssistantMessage(JSON.stringify(report))]);
  let taskId = "";
  project.setResponses([
    call("create_task", { title: "Verify totals", inboxItemIds: [inboxItem.id] }),
    (transcript) => {
      taskId = parseWire(TaskRecordSchema, JSON.parse(resultText(transcript, "create_task"))).id;
      return call("delegate_worker", { taskId, objective: "Verify totals", capabilities: [] });
    },
    fauxAssistantMessage("Verification started"),
    () => call("update_task", { taskId, status: "done", result: "Totals verified" }),
    fauxAssistantMessage("Verification complete"),
  ]);
  expect(await run(targetUrl, { prompt: "Verify the totals" })).toMatchObject({ status: "done" });
  await runtime.waitForIdle();

  const { ledger } = await runtime.inspect();
  const tasks = Object.values(ledger.tasks);
  const works = Object.values(ledger.works);
  expect(tasks).toMatchObject([
    { id: taskId, inboxItemIds: [inboxItem.id], status: "done", result: "Totals verified" },
  ]);
  expect(works).toMatchObject([{ work: { taskId }, status: "completed", report }]);
  const before = await runtime.timeline.page();
  const beforeMessages = (await runtime.root.context(BACKGROUND_CONTEXT)).messages;

  main.setResponses([
    readProjectProgress(target.id),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_project_inbox"))).toEqual([inboxItem]);
      expect(JSON.parse(resultText(transcript, "list_tasks"))).toEqual(tasks);
      return readProjectProgress(other.id);
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_project_inbox"))).toEqual([]);
      expect(JSON.parse(resultText(transcript, "list_tasks"))).toEqual([]);
      return fauxAssistantMessage("Target verified its totals; Other has no records");
    },
  ]);
  const prompt = "Report Target and Other progress";
  expect(await run(`${daemon.url}/main`, { prompt })).toEqual({
    status: "done",
    answer: "Target verified its totals; Other has no records",
    ledger: EMPTY_LEDGER,
    surfaces: {},
  });
  const mainMessages = (await getMain().root.context(BACKGROUND_CONTEXT)).messages;
  expect(mainMessages.filter(({ role }) => role === "user")).toMatchObject([{ content: prompt }]);
  expect((await runtime.inspect()).ledger).toEqual(ledger);
  expect(await runtime.timeline.page()).toEqual(before);
  expect((await runtime.root.context(BACKGROUND_CONTEXT)).messages).toEqual(beforeMessages);
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  const untouched = getRuntime(other.id);
  expect((await untouched.inspect()).ledger).toEqual(EMPTY_LEDGER);
  expect((await untouched.timeline.page())?.events).toEqual([]);
  expect(await untouched.runState()).toEqual({ active: false, queued: 0 });
});

it.for(["list_project_inbox", "list_tasks", "send_to_project"])(
  "returns an unknown project as a %s tool error",
  async (tool, { onTestFinished }) => {
    const { start } = await mainChatFixture(onTestFinished);
    const { daemon, main } = await start();
    const projectId = "missing";
    main.setResponses([
      call(
        tool,
        tool === "send_to_project"
          ? { projectId, type: "proposal", title: "No target" }
          : { projectId },
      ),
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

it("persists passive main delivery and status changes across HTTP, SSE, and SQLite restart", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const original = await start();
  const root = join(directory, "project");
  await mkdir(root);
  const { id: projectId } = await registerProject(original.daemon.url, "Project", root);
  const url = `${original.daemon.url}/main`;
  const events = await openEvents(url, onTestFinished);
  expect(parseWire(TimelineSnapshotSchema, (await events()).data).ledger).toEqual(EMPTY_LEDGER);
  const runtime = original.getMain();
  const input = { type: "notice", title: "  Totals verified  ", creationKey: "totals" } as const;
  const notice = await runtime.receiveFromProject(projectId, input);
  expect(notice).toMatchObject({ title: "Totals verified", projectId, status: "open" });
  expect(await nextInboxUpsert(events)).toEqual({
    type: "inbox.item",
    itemId: notice.id,
    record: notice,
  });
  expect(await runtime.runState()).toEqual({ active: false, queued: 0 });
  expect(
    (await runtime.root.context(BACKGROUND_CONTEXT)).messages.filter(
      ({ role }) => role !== "system",
    ),
  ).toEqual([]);

  const started = latch();
  const finish = latch();
  const prompt = "Check my messages";
  original.main.setResponses([
    async () => {
      started.resolve();
      await finish.promise;
      return call("list_inbox");
    },
    (transcript) => {
      assert(question !== undefined);
      expect(JSON.parse(resultText(transcript, "list_inbox"))).toEqual([notice, question]);
      return call("mark_inbox_item_done", { inboxItemId: question.id });
    },
    (transcript) => {
      expect(resultText(transcript, "mark_inbox_item_done", true)).toContain(
        "needs a delivered answer",
      );
      return call("mark_inbox_item_done", { inboxItemId: notice.id });
    },
    (transcript) => {
      done = parseWire(InboxItemSchema, JSON.parse(resultText(transcript, "mark_inbox_item_done")));
      expect(done).toMatchObject({ id: notice.id, status: "done" });
      return call("mark_inbox_item_done", { inboxItemId: notice.id });
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "mark_inbox_item_done"))).toEqual(done);
      return fauxAssistantMessage("Totals verified. Should we export them?");
    },
  ]);
  let question: ReturnType<typeof InboxItemSchema.parse> | undefined;
  let done: typeof question;
  const busy = run(url, { prompt });
  try {
    await started.promise;
    question = await runtime.receiveFromProject(projectId, {
      type: "question",
      title: "Export totals?",
      creationKey: "export-question",
    });
    expect(await runtime.runState()).toEqual({ active: true, queued: 0 });
    expect(await nextInboxUpsert(events)).toEqual({
      type: "inbox.item",
      itemId: question.id,
      record: question,
    });
  } finally {
    finish.resolve();
  }
  const result = await busy;
  assert(question !== undefined && done !== undefined);
  expect(await nextInboxUpsert(events)).toEqual({
    type: "inbox.item",
    itemId: notice.id,
    record: done,
  });
  events.abort();
  await runtime.waitForIdle();
  const ledger = { ...EMPTY_LEDGER, inbox: { [notice.id]: done, [question.id]: question } };
  expect(result).toEqual({
    status: "done",
    answer: "Totals verified. Should we export them?",
    ledger,
    surfaces: {},
  });
  expect(
    (await runtime.root.context(BACKGROUND_CONTEXT)).messages.filter(({ role }) => role === "user"),
  ).toMatchObject([{ content: prompt }]);
  const upserts = (await runtime.timeline.page())?.events
    .map(({ item }) => item)
    .filter((item) => item.type === "inbox.item");
  expect(upserts?.map(({ record }) => record)).toEqual([notice, question, done]);
  await original.daemon.close();

  const restarted = await start();
  const reopenedUrl = `${restarted.daemon.url}/main`;
  const reopenedEvents = await openEvents(reopenedUrl, onTestFinished);
  const snapshot = await reopenedEvents();
  expect(snapshot.event).toBe("snapshot");
  expect(parseWire(TimelineSnapshotSchema, snapshot.data).ledger).toEqual(ledger);
  reopenedEvents.abort();
  expect(parseWire(TxtbxInspectionSchema, await getJson(`${reopenedUrl}/snapshot`))).toMatchObject({
    ledger,
    surfaces: {},
  });
  expect(await getJson(`${reopenedUrl}/inbox`)).toEqual([done, question]);
  const reopened = restarted.getMain();
  expect(await reopened.receiveFromProject(projectId, input)).toEqual(done);
  expect(
    (await reopened.timeline.page())?.events
      .map(({ item }) => item)
      .filter(({ type }) => type === "inbox.item"),
  ).toEqual(upserts);
  expect(await reopened.runState()).toEqual({ active: false, queued: 0 });
});

it("lists the main inbox from the CLI but does not expose inbox mutations over HTTP", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, getMain } = await start();
  const cli = (daemonUrl: string | undefined, ...args: Array<string>) =>
    runCli(process.execPath, [cliPath, "main-inbox", ...args], {
      cwd: directory,
      env: { ...process.env, TXTBX_DAEMON_URL: daemonUrl },
    });
  const url = `${daemon.url}/main/inbox`;
  expect((await post(url, { type: "notice", title: "External" })).status).toBe(404);
  expect((await cli(undefined, "--daemon-url", daemon.url)).stdout).toBe("Inbox is empty.\n");
  const root = join(directory, "project");
  await mkdir(root);
  const { id: projectId } = await registerProject(daemon.url, "Project", root);
  const notice = await getMain().receiveFromProject(projectId, {
    type: "notice",
    title: "Report",
    body: "First line\nSecond line",
    relatedId: "inbox-06ab83c8-f000-4646-855b-4cdf4189b904",
    creationKey: "report",
  });
  for (const method of ["PATCH", "POST"]) {
    expect(
      (await fetch(`${url}/${notice.id}`, { method, body: JSON.stringify({ status: "done" }) }))
        .status,
    ).toBe(404);
  }
  expect((await cli(daemon.url)).stdout).toBe(
    `- ${notice.id} [notice/open] Report\n  Project: ${projectId}\n  First line\n  Second line\n  Related item: ${notice.relatedId}\n`,
  );
  expect(JSON.parse((await cli(daemon.url, "--json")).stdout)).toEqual([notice]);
  await expect(cli(undefined)).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("main-inbox requires --daemon-url"),
  });
  await expect(cli(daemon.url, "--project", projectId)).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("main-inbox does not take --project"),
  });
}, 10_000);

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

it("replays an interrupted main-chat send_to_project without another project record or notice", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const root = join(directory, "project");
  await mkdir(root);
  const original = await start({ openMainStorage: interruptToolResults });
  const project = await registerProject(original.daemon.url, "Project", root);
  original.project.setResponses([fauxAssistantMessage("Notice received")]);
  const title = "Send once";
  original.main.setResponses([
    call("send_to_project", { projectId: project.id, type: "proposal", title }),
  ]);
  await getJson(`${original.daemon.url}/main/snapshot`);
  const input = { prompt: "Send a proposal", requestId: "send-once" };
  const runtime = original.getMain();
  await expect(runtime.run(input.prompt, { requestId: input.requestId })).rejects.toThrow();
  expect(await runtime.harness.closed).toMatchObject({ kind: "failed" });
  const target = original.getRuntime(project.id);
  await target.waitForIdle();
  const [record] = await target.listInbox();
  expect(record).toMatchObject({ title, status: "open" });
  await original.daemon.close();

  const restarted = await start({
    beforeListen(main) {
      main.setResponses([
        (transcript) => {
          expect(
            parseWire(InboxItemSchema, JSON.parse(resultText(transcript, "send_to_project"))),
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
  expect(await reopened.listInbox()).toEqual([record]);
  expect((await reopened.timeline.page())?.events.map(({ item }) => item.type)).toEqual([
    "inbox.item",
    "orchestrator.message",
  ]);
  const { messages } = await reopened.root.context(BACKGROUND_CONTEXT);
  expect(messages.filter(({ role }) => role === "user")).toMatchObject([
    { content: `New txtbx inbox item: ${record.id}. Use list_inbox to read it.` },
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

it("discards a staged project registration when main chat is aborted before rename", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  let createProject: MockInstance<MainChatProjects["createProject"]> | undefined;
  const { daemon, main } = await start({
    configureProjects(projects) {
      createProject = vi.spyOn(projects, "createProject");
    },
  });
  const root = join(directory, "project");
  await mkdir(root);
  const staged = latch();
  const release = latch();
  const openFile = vi.mocked(open);
  const originalOpen = openFile.getMockImplementation();
  assert(originalOpen !== undefined);
  onTestFinished(() => {
    release.resolve();
    openFile.mockReset();
  });
  const stateDirectory = join(directory, "state");
  const temporaryPath = join(stateDirectory, "projects.json.tmp");
  openFile.mockImplementation(async (...args) => {
    const file = await originalOpen(...args);
    if (args[0] === temporaryPath) {
      const sync = file.sync.bind(file);
      vi.spyOn(file, "sync").mockImplementationOnce(async () => {
        await sync();
        staged.resolve();
        await release.promise;
      });
    }
    return file;
  });

  const mainUrl = `${daemon.url}/main`;
  main.setResponses([call("create_project", { name: "Aborted project", root })]);
  const running = run(mainUrl, { prompt: "Register a project" });
  try {
    await staged.promise;
    await abortBeforeRelease(mainUrl, createProject?.mock.lastCall?.[1], release.resolve);
  } finally {
    release.resolve();
  }
  expect(await running).toMatchObject({ status: "unanswered", reason: "aborted" });
  expect(await getJson(`${daemon.url}/projects`)).toEqual([]);
  const stateFiles = await readdir(stateDirectory);
  expect(stateFiles).not.toContain("projects.json");
  expect(stateFiles).not.toContain("projects.json.tmp");
});

it("discards a staged proposal and its notice when main chat is aborted before commit", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, getRuntime } = await start();
  const root = join(directory, "project");
  await mkdir(root);
  const { id } = await registerProject(daemon.url, "Project", root);
  const projectUrl = `${daemon.url}/projects/${id}`;
  await getJson(`${projectUrl}/snapshot`);
  const target = getRuntime(id);
  const createInboxItem = vi.spyOn(target, "createInboxItem");
  const staged = latch();
  const release = latch();
  onTestFinished(release.resolve);
  const admit = target.root.admit.bind(target.root);
  vi.spyOn(target.root, "admit").mockImplementationOnce(async (tx, input) => {
    const submission = await admit(tx, input);
    staged.resolve();
    await release.promise;
    return submission;
  });

  const mainUrl = `${daemon.url}/main`;
  main.setResponses([
    call("send_to_project", { projectId: id, type: "proposal", title: "Aborted proposal" }),
  ]);
  const running = run(mainUrl, { prompt: "Route a proposal" });
  try {
    await staged.promise;
    await abortBeforeRelease(mainUrl, createInboxItem.mock.lastCall?.[1]?.signal, release.resolve);
  } finally {
    release.resolve();
  }
  expect(await running).toMatchObject({ status: "unanswered", reason: "aborted" });
  await target.waitForIdle();
  expect(await getJson(`${projectUrl}/inbox`)).toEqual([]);
  expect(await target.runState()).toEqual({ active: false, queued: 0 });
  expect((await target.timeline.page())?.events).toEqual([]);
  const { messages } = await target.root.context(BACKGROUND_CONTEXT);
  expect(messages.filter(({ role }) => role === "user")).toEqual([]);
});

it("keeps main-chat tool creation keys separate from HTTP inbox creation keys", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, getRuntime } = await start();
  const root = join(directory, "project");
  await mkdir(root);
  const { id } = await registerProject(daemon.url, "Project", root);
  const projectUrl = `${daemon.url}/projects/${id}`;
  await getJson(`${projectUrl}/snapshot`);
  const target = getRuntime(id);
  const createInboxItem = vi.spyOn(target, "createInboxItem");
  project.setResponses([
    fauxAssistantMessage("First notice"),
    fauxAssistantMessage("Second notice"),
  ]);
  main.setResponses([
    call("send_to_project", { projectId: id, type: "proposal", title: "From main chat" }),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "send_to_project"))).toMatchObject({
        title: "From main chat",
      });
      return fauxAssistantMessage("Routed");
    },
  ]);
  expect(await run(`${daemon.url}/main`, { prompt: "Route a proposal" })).toMatchObject({
    status: "done",
    answer: "Routed",
  });
  const [routed] = await target.listInbox();
  const creationKey = createInboxItem.mock.calls[0]?.[0].creationKey;
  assert(creationKey !== undefined, "main chat did not supply a creation key");

  const input = { type: "proposal", title: "From HTTP", creationKey };
  const url = `${projectUrl}/inbox`;
  const response = await post(url, input);
  expect(response.status).toBe(201);
  const direct = parseWire(InboxItemSchema, await response.json());
  expect(direct).toMatchObject({ title: input.title });
  expect(direct.id).not.toBe(routed.id);
  const retry = await post(url, input);
  expect(retry.status).toBe(201);
  expect(await retry.json()).toEqual(direct);
  await target.waitForIdle();
  expect(await getJson(url)).toEqual([routed, direct]);
  const { messages } = await target.root.context(BACKGROUND_CONTEXT);
  expect(messages.filter(({ role }) => role === "user")).toMatchObject(
    [routed, direct].map(({ id }) => ({
      content: `New txtbx inbox item: ${id}. Use list_inbox to read it.`,
    })),
  );
});

it("closes a project opened by a main-chat tool while daemon shutdown drains it", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const lookup = latch();
  const release = latch();
  let closeProject: MockInstance<TxtbxRuntime["close"]> | undefined;
  const { daemon, main, getMain, getRuntime } = await start({
    configureProjects(projects) {
      const list = projects.listProjectInbox;
      vi.spyOn(projects, "listProjectInbox").mockImplementationOnce(async (id) => {
        lookup.resolve();
        await release.promise;
        const items = await list(id);
        closeProject = vi.spyOn(getRuntime(id), "close");
        return items;
      });
    },
  });
  const root = join(directory, "project");
  await mkdir(root);
  const { id } = await registerProject(daemon.url, "Project", root);
  onTestFinished(async () => {
    release.resolve();
    if (closeProject?.mock.calls.length === 0) {
      await getRuntime(id).close();
    }
  });
  await getJson(`${daemon.url}/main/snapshot`);
  const runtime = getMain();
  const closeMain = runtime.close.bind(runtime);
  vi.spyOn(runtime, "close").mockImplementationOnce(() => {
    const closed = closeMain();
    // Only now let the in-flight tool's lookup add a project to the daemon's map.
    release.resolve();
    return closed;
  });

  main.setResponses([call("list_project_inbox", { projectId: id })]);
  // Run directly so the test exercises runtime ordering, not the HTTP drain timer.
  const running = runtime.run("Read the project inbox").catch((error: unknown) => error);
  await lookup.promise;
  await daemon.close();
  expect(await running).toMatchObject({ message: "Harness is closed" });
  assert(closeProject !== undefined, "main chat did not open the project during shutdown");
  expect(closeProject).toHaveBeenCalledOnce();
  expect(await getRuntime(id).harness.closed).toEqual({ kind: "closed" });
});

it("returns a main question's answer to its originating project exactly once", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, getMain, getRuntime } = await start();
  const target = await createTestProject(daemon.url, directory, "Target");
  const other = await createTestProject(daemon.url, directory, "Other");
  const mainUrl = `${daemon.url}/main`;
  await getJson(`${target.url}/snapshot`);
  await expect(access(join(directory, "state", "main.sqlite"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  project.setResponses([
    call("send_to_main", { type: "question", title: "Keep old exports readable?" }),
    fauxAssistantMessage("Asked main for a decision"),
  ]);
  expect(await run(target.url, { prompt: "Ask about compatibility" })).toMatchObject({
    answer: "Asked main for a decision",
  });
  const [question] = await getMain().listInbox();
  expect(question).toMatchObject({ projectId: target.id, type: "question", status: "open" });
  expect(await getMain().runState()).toEqual({ active: false, queued: 0 });
  expect(await getMain().timeline.page()).toMatchObject({
    events: [{ item: { type: "inbox.item", record: question } }],
  });
  main.setResponses([
    call("list_inbox"),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_inbox"))).toEqual([question]);
      return fauxAssistantMessage("Should we keep old exports readable?");
    },
  ]);
  expect(await run(mainUrl, { prompt: "Any questions?" })).toMatchObject({
    answer: "Should we keep old exports readable?",
    ledger: { inbox: { [question.id]: question } },
  });

  const started = latch();
  const release = latch();
  project.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("Finished the current turn");
    },
    fauxAssistantMessage("Received the decision"),
  ]);
  const busy = run(target.url, { prompt: "Keep working" });
  const reply = {
    projectId: target.id,
    type: "instruction",
    title: "Keep old exports readable",
    body: "Preserve compatibility with existing exports when changing the format.",
    relatedId: question.id,
  };
  const markDone = call("mark_inbox_item_done", { inboxItemId: question.id });
  let instructionId = "";
  try {
    await started.promise;
    main.setResponses([
      call("send_to_project", reply),
      (transcript) => {
        const instruction = inboxResult(transcript, "send_to_project");
        expect(instruction).toMatchObject({
          type: reply.type,
          relatedId: question.id,
          status: "open",
        });
        instructionId = instruction.id;
        return markDone;
      },
      () => call("send_to_project", { ...reply, title: ` ${reply.title} ` }),
      (transcript) => {
        expect(inboxResult(transcript, "send_to_project").id).toBe(instructionId);
        return call("send_to_project", { ...reply, body: "Change the decision" });
      },
      (transcript) => {
        expect(resultText(transcript, "send_to_project", true)).toContain(
          "different inbox item content",
        );
        return fauxAssistantMessage("Decision delivered");
      },
    ]);
    expect(await run(mainUrl, { prompt: "Yes, keep compatibility" })).toMatchObject({
      answer: "Decision delivered",
      ledger: { inbox: { [question.id]: { status: "done" } } },
    });
    expect(await getRuntime(target.id).runState()).toEqual({ active: true, queued: 1 });
    expect(await getJson(`${other.url}/inbox`)).toEqual([]);
  } finally {
    release.resolve();
    await busy;
  }
  const runtime = getRuntime(target.id);
  await runtime.waitForIdle();
  expect(await runtime.listInbox()).toMatchObject([{ id: instructionId, relatedId: question.id }]);
  const { messages } = await runtime.root.context(BACKGROUND_CONTEXT);
  expect(messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual([
    "Ask about compatibility",
    "Keep working",
    `New txtbx inbox item: ${instructionId}. Use list_inbox to read it.`,
  ]);
});

it.for(["instruction", "question"] as const)(
  "requires a delivered final notice to close a project %s and processes the notice on the next main turn",
  async (type, { onTestFinished }) => {
    const { directory, start } = await mainChatFixture(onTestFinished);
    const { daemon, main, project, getMain, getRuntime } = await start();
    const target = await createTestProject(daemon.url, directory, "Target");
    const other = await createTestProject(daemon.url, directory, "Other");
    const mainUrl = `${daemon.url}/main`;
    project.setResponses([fauxAssistantMessage("Received")]);
    main.setResponses([
      call("send_to_project", { projectId: target.id, type, title: "Verify export totals" }),
      fauxAssistantMessage("Sent for verification"),
    ]);
    expect(await run(mainUrl, { prompt: "Check the export totals in Target" })).toMatchObject({
      answer: "Sent for verification",
    });
    const runtime = getRuntime(target.id);
    await runtime.waitForIdle();
    const [item] = await runtime.listInbox();
    // Simulate another project's report being present in main's database. A real
    // orchestrator cannot link to another project's inbox item in the first place.
    const otherReport = await getMain().receiveFromProject(other.id, {
      type: "notice",
      title: "Someone else's totals match",
      relatedId: item.id,
      result: true,
    });
    // A matching notice alone is not evidence: this delivery used a tool key, not a result key.
    const interim = await getMain().receiveFromProject(target.id, {
      type: "notice",
      title: "Verification started",
      relatedId: item.id,
      creationKey: "interim-report",
    });
    const closeItem = () => call("update_inbox_item", { inboxItemId: item.id, status: "done" });
    const report = {
      type: "notice",
      relatedId: item.id,
      title: "Totals verified",
      body: "They match the export.",
    };
    project.setResponses([
      call("send_to_main", { type: "question", title: "Which totals?", relatedId: item.id }),
      closeItem(),
      (transcript) => {
        expect(resultText(transcript, "update_inbox_item", true)).toContain(
          "needs a delivered result notice",
        );
        return call("send_to_main", report);
      },
      (transcript) => {
        expect(inboxResult(transcript, "send_to_main")).toMatchObject({
          ...report,
          projectId: target.id,
        });
        return closeItem();
      },
      (transcript) => {
        expect(inboxResult(transcript, "update_inbox_item").status).toBe("done");
        return call("send_to_main", report);
      },
      (transcript) => {
        const notice = inboxResult(transcript, "send_to_main");
        const notices = transcript.messages.filter(
          (message) => message.role === "toolResult" && message.toolName === "send_to_main",
        );
        expect(notices.at(-1)?.content).toEqual(notices.at(-2)?.content);
        expect(notice).toMatchObject({ ...report, projectId: target.id });
        return closeItem();
      },
      fauxAssistantMessage("Verified and reported"),
    ]);
    expect(await run(target.url, { prompt: "Process the totals item" })).toMatchObject({
      answer: "Verified and reported",
      ledger: { inbox: { [item.id]: { status: "done" } } },
    });
    expect(
      (await runtime.timeline.page())?.events.filter(({ item }) => item.type === "inbox.item"),
    ).toHaveLength(2);
    expect(await getMain().runState()).toEqual({ active: false, queued: 0 });
    const [unrelated, nonResult, clarification, result] = await getMain().listInbox();
    expect(unrelated).toEqual(otherReport);
    expect(nonResult).toEqual(interim);
    expect(clarification).toMatchObject({ type: "question", relatedId: item.id });
    expect(result).toMatchObject({ ...report, status: "open", projectId: target.id });
    main.setResponses([
      call("list_inbox"),
      (transcript) => {
        expect(JSON.parse(resultText(transcript, "list_inbox"))).toEqual([
          unrelated,
          nonResult,
          clarification,
          result,
        ]);
        return call("mark_inbox_item_done", { inboxItemId: result.id });
      },
      fauxAssistantMessage("Target verified the totals"),
    ]);
    expect(await run(mainUrl, { prompt: "Any results from Target?" })).toMatchObject({
      answer: "Target verified the totals",
      ledger: { inbox: { [result.id]: { status: "done" } } },
    });
  },
);

it("reports proposal declines and verified completion explicitly without closing accepted proposals", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, project, getRuntime, getMain } = await start();
  const target = await createTestProject(daemon.url, directory, "Target");
  project.setResponses([fauxAssistantMessage("Received"), fauxAssistantMessage("Received")]);
  for (const title of ["Remove old export support", "Verify new export"]) {
    expect((await post(`${target.url}/inbox`, { type: "proposal", title })).status).toBe(201);
  }
  const runtime = getRuntime(target.id);
  await runtime.waitForIdle();
  const [declined, accepted] = await runtime.listInbox();
  const reason = "Old exports must stay readable";
  const outcome = "New exports round-trip correctly";
  const expectedReports = [
    { type: "notice", relatedId: declined.id, title: "Declined", body: reason },
    { type: "notice", relatedId: accepted.id, title: "Completed", body: outcome },
  ];
  let taskId = "";
  project.setResponses([
    call("update_inbox_item", {
      inboxItemId: declined.id,
      status: "declined",
      statusReason: reason,
    }),
    call("send_to_main", expectedReports[0]),
    call("create_task", { title: "Check export round-trip", inboxItemIds: [accepted.id] }),
    (transcript) => {
      taskId = parseWire(TaskRecordSchema, JSON.parse(resultText(transcript, "create_task"))).id;
      return call("update_inbox_item", { inboxItemId: accepted.id, status: "accepted" });
    },
    () => call("update_task", { taskId, status: "done", result: outcome }),
    call("send_to_main", expectedReports[1]),
    fauxAssistantMessage("Reported both outcomes"),
  ]);
  expect(await run(target.url, { prompt: "Triage the two proposals" })).toMatchObject({
    answer: "Reported both outcomes",
    ledger: {
      inbox: {
        [declined.id]: { status: "declined", statusReason: reason },
        [accepted.id]: { status: "accepted" },
      },
    },
  });
  expect(await runtime.listTasks()).toMatchObject([
    { status: "done", result: outcome, inboxItemIds: [accepted.id] },
  ]);
  expect(await getMain().listInbox()).toMatchObject(expectedReports);
});

it("rejects invalid reply references, recipient projects, and project-to-main types", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, getMain, getRuntime } = await start();
  const target = await createTestProject(daemon.url, directory, "Target");
  const other = await createTestProject(daemon.url, directory, "Other");
  const mainUrl = `${daemon.url}/main`;
  await getJson(`${mainUrl}/snapshot`);
  const question = await getMain().receiveFromProject(target.id, {
    type: "question",
    title: "Keep the old format?",
    creationKey: "question",
  });
  const notice = await getMain().receiveFromProject(target.id, {
    type: "notice",
    title: "Finished",
    creationKey: "notice",
  });
  project.setResponses([fauxAssistantMessage("Received the notice")]);
  expect((await post(`${target.url}/inbox`, { type: "notice", title: "FYI" })).status).toBe(201);
  await getRuntime(target.id).waitForIdle();
  const [projectNotice] = await getRuntime(target.id).listInbox();
  const unknownId = "inbox-06ab83c8-f000-4646-855b-4cdf4189b903";
  const defaultReply = {
    type: "instruction",
    title: "Keep it",
    projectId: target.id,
    relatedId: question.id,
  };
  const mainErrors = [
    [{ relatedId: "bad-format" }, "Expected an inbox ID"],
    [{ relatedId: unknownId }, "unknown inbox item"],
    [{ projectId: other.id }, "belongs to a different project"],
    [{ relatedId: notice.id }, "can only reply to a main inbox question"],
    [{ type: "notice" }, "Only project instructions"],
  ] as const;
  main.setResponses([
    call("send_to_project", { ...defaultReply, ...mainErrors[0][0] }),
    ...mainErrors.map(([, error], index) => (transcript: { messages: ReadonlyArray<Message> }) => {
      expect(resultText(transcript, "send_to_project", true)).toContain(error);
      const next = mainErrors[index + 1];
      return next === undefined
        ? fauxAssistantMessage("No reply delivered")
        : call("send_to_project", { ...defaultReply, ...next[0] });
    }),
  ]);
  expect(await run(mainUrl, { prompt: "Try invalid answers" })).toMatchObject({
    answer: "No reply delivered",
  });
  expect(await getJson(`${target.url}/inbox`)).toEqual([projectNotice]);
  expect(await getJson(`${other.url}/inbox`)).toEqual([]);

  const outbound = { type: "notice", title: "Invalid report" };
  project.setResponses([
    call("send_to_main", { ...outbound, relatedId: unknownId }),
    (transcript) => {
      expect(resultText(transcript, "send_to_main", true)).toContain("unknown inbox item");
      return call("send_to_main", { ...outbound, relatedId: projectNotice.id });
    },
    (transcript) => {
      expect(resultText(transcript, "send_to_main", true)).toContain(
        "Cannot reply to a project inbox notice",
      );
      return call("send_to_main", { ...outbound, type: "instruction" });
    },
    (transcript) => {
      resultText(transcript, "send_to_main", true);
      return call("send_to_main", { ...outbound, type: "proposal" });
    },
    (transcript) => {
      resultText(transcript, "send_to_main", true);
      return fauxAssistantMessage("No report delivered");
    },
  ]);
  expect(await run(target.url, { prompt: "Try invalid reports" })).toMatchObject({
    answer: "No report delivered",
  });
  expect(await getMain().listInbox()).toEqual([question, notice]);
});

it("replays a project send after restarting both databases and isolates identical task IDs", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const sends: Array<MockInstance<MainInboxPort["send"]>> = [];
  const configureMainInbox = (port: MainInboxPort) => sends.push(vi.spyOn(port, "send"));
  const original = await start({ openProjectStorage: interruptToolResults, configureMainInbox });
  const target = await createTestProject(original.daemon.url, directory, "Target");
  const requestId = "send-once";
  const prompt = "Share the report";
  const report = { type: "notice", title: "Report for main" };
  original.project.setResponses([call("send_to_main", report)]);
  await getJson(`${target.url}/snapshot`);
  const sender = original.getRuntime(target.id);
  await expect(sender.run(prompt, { requestId })).rejects.toThrow();
  expect(await sender.harness.closed).toMatchObject({ kind: "failed" });
  const [delivered] = await original.getMain().listInbox();
  expect(delivered).toMatchObject({ ...report, projectId: target.id });
  await original.daemon.close();

  const restarted = await start({ configureMainInbox });
  restarted.project.setResponses([
    (transcript) => {
      expect(inboxResult(transcript, "send_to_main")).toEqual(delivered);
      return fauxAssistantMessage("Already delivered");
    },
  ]);
  expect(
    await run(`${restarted.daemon.url}/projects/${target.id}`, { prompt, requestId }),
  ).toMatchObject({ answer: "Already delivered" });
  const mainRuntime = restarted.getMain();
  expect(await mainRuntime.listInbox()).toEqual([delivered]);
  expect((await mainRuntime.timeline.page())?.events.map(({ item }) => item)).toEqual([
    { type: "inbox.item", itemId: delivered.id, record: delivered },
  ]);
  const other = await createTestProject(restarted.daemon.url, directory, "Other");
  await getJson(`${other.url}/snapshot`);
  restarted.project.setResponses([
    call("send_to_main", report),
    fauxAssistantMessage("Other report delivered"),
  ]);
  expect(await run(other.url, { prompt, requestId })).toMatchObject({
    answer: "Other report delivered",
  });
  const creationKeys = sends.map((send) => send.mock.calls[0]?.[0]);
  expect(creationKeys[0]).toHaveProperty("creationKey", expect.stringMatching(/^\d+$/));
  expect(creationKeys).toEqual([creationKeys[0], creationKeys[0], creationKeys[0]]);
  expect(await mainRuntime.listInbox()).toMatchObject([
    delivered,
    { ...report, projectId: other.id },
  ]);
  expect(await mainRuntime.runState()).toEqual({ active: false, queued: 0 });
});

it.for(["before commit", "after commit"] as const)(
  "aborts an outbound delivery %s without undoing committed records",
  async (when, { onTestFinished }) => {
    const { directory, start } = await mainChatFixture(onTestFinished);
    const { daemon, project, getMain } = await start();
    const target = await createTestProject(daemon.url, directory, "Target");
    await getJson(`${daemon.url}/main/snapshot`);
    const main = getMain();
    const staged = latch();
    const release = latch();
    if (when === "before commit") {
      const commit = main.root.commit.bind(main.root);
      vi.spyOn(main.root, "commit").mockImplementationOnce((operation, context) =>
        commit(async (tx) => {
          const appendEntry = tx.appendEntry.bind(tx);
          vi.spyOn(tx, "appendEntry").mockImplementationOnce(async (...args) => {
            const entry = await appendEntry(...args);
            staged.resolve();
            await release.promise;
            return entry;
          });
          return operation(tx);
        }, context),
      );
    }
    const receive = main.receiveFromProject.bind(main);
    const delivery = vi
      .spyOn(main, "receiveFromProject")
      .mockImplementationOnce(async (...args) => {
        const item = await receive(...args);
        if (when === "after commit") {
          staged.resolve();
          await release.promise;
        }
        return item;
      });
    project.setResponses([call("send_to_main", { type: "notice", title: "Report" })]);
    const running = run(target.url, { prompt: "Send a report" });
    try {
      await staged.promise;
      await abortBeforeRelease(target.url, delivery.mock.lastCall?.[2], release.resolve);
    } finally {
      release.resolve();
    }
    expect(await running).toMatchObject({ status: "unanswered", reason: "aborted" });
    const items = await main.listInbox();
    expect((await main.timeline.page())?.events.map(({ item }) => item)).toEqual(
      items.map((record) => ({ type: "inbox.item", itemId: record.id, record })),
    );
    if (when === "before commit") {
      expect(items).toEqual([]);
    } else {
      expect(items).toMatchObject([{ title: "Report", projectId: target.id, status: "open" }]);
    }
    expect(await main.runState()).toEqual({ active: false, queued: 0 });
  },
);

it("delivers in both directions while both chats have active turns", async ({ onTestFinished }) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const { daemon, main, project, getMain, getRuntime } = await start();
  const target = await createTestProject(daemon.url, directory, "Target");
  const mainUrl = `${daemon.url}/main`;
  const mainStarted = latch();
  const projectStarted = latch();
  const release = latch();
  main.setResponses([
    async () => {
      mainStarted.resolve();
      await release.promise;
      return call("send_to_project", {
        type: "instruction",
        projectId: target.id,
        title: "Verify the report",
      });
    },
    (transcript) => {
      expect(inboxResult(transcript, "send_to_project").title).toBe("Verify the report");
      return fauxAssistantMessage("Instruction delivered");
    },
  ]);
  project.setResponses([
    async () => {
      projectStarted.resolve();
      await release.promise;
      return call("send_to_main", { type: "notice", title: "Report ready" });
    },
    (transcript) => {
      expect(inboxResult(transcript, "send_to_main").title).toBe("Report ready");
      return fauxAssistantMessage("Report delivered");
    },
    fauxAssistantMessage("Instruction received"),
  ]);
  const mainRun = run(mainUrl, { prompt: "Ask Target to verify the report" });
  const projectRun = run(target.url, { prompt: "Let main know the report is ready" });
  try {
    await Promise.all([mainStarted.promise, projectStarted.promise]);
  } finally {
    release.resolve();
  }
  const [mainResult, projectResult] = await Promise.all([mainRun, projectRun]);
  expect(mainResult.answer).toBe("Instruction delivered");
  expect(projectResult.answer).toBe("Report delivered");
  expect(await getMain().listInbox()).toMatchObject([{ type: "notice", title: "Report ready" }]);
  expect(await getRuntime(target.id).listInbox()).toMatchObject([
    { type: "instruction", title: "Verify the report" },
  ]);
});

it("drains an admitted project send and rejects new unsignalled inbox operations during shutdown", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  let port: MainInboxPort | undefined;
  const { daemon, getMain } = await start({
    configureMainInbox: (mainInbox) => {
      port = mainInbox;
    },
  });
  const target = await createTestProject(daemon.url, directory, "Target");
  await getJson(`${target.url}/snapshot`);
  await getJson(`${daemon.url}/main/snapshot`);
  assert(port !== undefined);
  const main = getMain();
  const arrived = latch();
  const release = latch();
  onTestFinished(release.resolve);
  const receive = main.receiveFromProject.bind(main);
  const delivery = vi.spyOn(main, "receiveFromProject").mockImplementationOnce(async (...args) => {
    arrived.resolve();
    await release.promise;
    return receive(...args);
  });
  const close = vi.spyOn(main, "close");
  const input = {
    type: "notice",
    title: "In flight at shutdown",
    creationKey: "in-flight",
  } as const;
  const inFlight = port.send(input, undefined);
  await arrived.promise;
  const closing = daemon.close();
  const unavailable = "Main inbox delivery is unavailable during daemon shutdown";
  try {
    await expect.poll(() => port?.hasResultNotice("unused").catch(String)).toContain(unavailable);
    expect(close).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
  expect(await inFlight).toMatchObject({ title: input.title, projectId: target.id });
  await closing;
  expect(close).toHaveBeenCalledOnce();
  await expect(port.send({ ...input, creationKey: "late" }, undefined)).rejects.toThrow(
    unavailable,
  );
  await expect(port.hasResultNotice("unused")).rejects.toThrow(unavailable);
  expect(delivery).toHaveBeenCalledOnce();
  expect(await main.harness.closed).toEqual({ kind: "closed" });
});

it("replays a project send that reaches the gate during daemon shutdown", async ({
  onTestFinished,
}) => {
  const { directory, start } = await mainChatFixture(onTestFinished);
  const atSend = latch();
  const mainClosing = latch();
  const sendReachedGate = latch();
  const releaseMain = latch();
  let sendSettled = false;
  const original = await start({
    configureMainInbox(port) {
      const send = port.send;
      vi.spyOn(port, "send").mockImplementationOnce(async (...args) => {
        atSend.resolve();
        await mainClosing.promise;
        try {
          const pending = send(...args);
          sendReachedGate.resolve();
          return await pending;
        } finally {
          sendSettled = true;
        }
      });
    },
  });
  onTestFinished(releaseMain.resolve);
  const target = await createTestProject(original.daemon.url, directory, "Target");
  await getJson(`${original.daemon.url}/main/snapshot`);
  const main = original.getMain();
  const closeMain = main.close.bind(main);
  vi.spyOn(main, "close").mockImplementationOnce(async () => {
    mainClosing.resolve();
    await releaseMain.promise;
    await closeMain();
  });
  const report = { type: "notice", title: "Report for main" };
  original.project.setResponses([call("send_to_main", report)]);
  // An inbox delivery starts a background turn that the project resumes on startup.
  const input = await post(`${target.url}/inbox`, { type: "instruction", title: "Report back" });
  expect(input.status).toBe(201);
  await input.json();
  await atSend.promise;

  const closing = original.daemon.close();
  try {
    await sendReachedGate.promise;
    await setImmediate();
    expect(sendSettled).toBe(false);
    expect(await main.listInbox()).toEqual([]);
  } finally {
    releaseMain.resolve();
    await closing;
  }
  expect(sendSettled).toBe(true);
  expect(await original.getRuntime(target.id).harness.closed).toEqual({ kind: "closed" });

  const replayed = latch();
  const restarted = await start({
    beforeListen(_main, project) {
      project.setResponses([
        (transcript) => {
          expect(inboxResult(transcript, "send_to_main")).toMatchObject({
            ...report,
            projectId: target.id,
          });
          replayed.resolve();
          return fauxAssistantMessage("Delivered after restart");
        },
      ]);
    },
  });
  await replayed.promise;
  await restarted.getRuntime(target.id).waitForIdle();
  expect(await restarted.getMain().listInbox()).toMatchObject([
    { ...report, projectId: target.id },
  ]);
});

function inboxResult(transcript: { messages: ReadonlyArray<Message> }, tool: string) {
  return parseWire(InboxItemSchema, JSON.parse(resultText(transcript, tool)));
}

async function createTestProject(daemonUrl: string, directory: string, name: string) {
  const root = join(directory, name);
  await mkdir(root);
  const project = await registerProject(daemonUrl, name, root);
  return { ...project, url: `${daemonUrl}/projects/${project.id}` };
}

async function abortBeforeRelease(
  senderUrl: string,
  signal: AbortSignal | undefined,
  release: () => void,
) {
  assert(signal !== undefined, "sender did not forward the tool's abort signal");
  expect(signal.aborted).toBe(false);
  const aborted = latch();
  signal.addEventListener("abort", aborted.resolve, { once: true });
  const pending = post(`${senderUrl}/abort`, {});
  await aborted.promise;
  release();
  const response = await pending;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "aborted" });
}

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
      beforeListen?: (
        main: ReturnType<typeof fauxProvider>,
        project: ReturnType<typeof fauxProvider>,
      ) => void;
      openMainStorage?: (databasePath: string) => Promise<Storage>;
      openProjectStorage?: (databasePath: string) => Promise<Storage>;
      configureProjects?: (projects: MainChatProjects) => void;
      configureMainInbox?: (mainInbox: MainInboxPort) => void;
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
    const workerModel = { provider: "faux-worker", modelId: "test" };
    const worker = fauxProvider({
      provider: workerModel.provider,
      models: [{ id: workerModel.modelId, name: "Worker" }],
    });
    const mainModels = createModels();
    mainModels.setProvider(main.provider);
    const projectModels = createModels();
    projectModels.setProvider(project.provider);
    projectModels.setProvider(worker.provider);
    options.beforeListen?.(main, project);
    const runtimes = new Map<string, TxtbxRuntime>();
    let mainRuntime: TxtbxMainChatRuntime | undefined;
    const daemon = await startDaemon({
      stateDirectory,
      port: 0,
      shutdownGraceMs: 50,
      async openRuntime(record, databasePath, mainInbox) {
        options.configureMainInbox?.(mainInbox);
        await mkdir(dirname(databasePath), { recursive: true });
        const runtime = await openTxtbxRuntime({
          storage: await (options.openProjectStorage ?? openNodeSqliteStorage)(databasePath),
          cwd: record.root,
          models: projectModels,
          orchestratorModel: DEMO_MODEL,
          workerModel,
          mainInbox,
          resume: "on_run",
        });
        runtimes.set(record.id, runtime);
        return runtime;
      },
      async openMainChat(databasePath, projects) {
        options.configureProjects?.(projects);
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
    return { daemon, main, project, worker, getMain, getRuntime };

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

function readProjectProgress(projectId: string) {
  return fauxAssistantMessage(
    [fauxToolCall("list_project_inbox", { projectId }), fauxToolCall("list_tasks", { projectId })],
    { stopReason: "toolUse" },
  );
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

async function nextInboxUpsert(events: Awaited<ReturnType<typeof openEvents>>) {
  for (;;) {
    const frame = await events();
    if (frame.event === "timeline") {
      const { item } = parseWire(TimelineEventSchema, frame.data);
      if (item.type === "inbox.item") {
        return item;
      }
    }
  }
}

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}
