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

it("reads real task and work records from only the requested project without changing it", async ({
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
    listProjectRecords(target.id),
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_tasks"))).toEqual(tasks);
      expect(JSON.parse(resultText(transcript, "list_works"))).toEqual(works);
      return listProjectRecords(other.id);
    },
    (transcript) => {
      expect(JSON.parse(resultText(transcript, "list_tasks"))).toEqual([]);
      expect(JSON.parse(resultText(transcript, "list_works"))).toEqual([]);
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

it.for(["list_project_inbox", "list_tasks", "list_works", "send_to_project"])(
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

async function abortBeforeRelease(
  mainUrl: string,
  signal: AbortSignal | undefined,
  release: () => void,
) {
  assert(signal !== undefined, "main chat did not forward the tool's abort signal");
  expect(signal.aborted).toBe(false);
  const aborted = latch();
  signal.addEventListener("abort", aborted.resolve, { once: true });
  const pending = post(`${mainUrl}/abort`, {});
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
      beforeListen?: (main: ReturnType<typeof fauxProvider>) => void;
      openMainStorage?: (databasePath: string) => Promise<Storage>;
      configureProjects?: (projects: MainChatProjects) => void;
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
    options.beforeListen?.(main);
    const runtimes = new Map<string, TxtbxRuntime>();
    let mainRuntime: TxtbxMainChatRuntime | undefined;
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
          workerModel,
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

function listProjectRecords(projectId: string) {
  return fauxAssistantMessage(
    [fauxToolCall("list_tasks", { projectId }), fauxToolCall("list_works", { projectId })],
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
