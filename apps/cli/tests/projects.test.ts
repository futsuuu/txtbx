import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  JsonValueSchema,
  ListProjectsResponseSchema,
  parseWire,
  ProjectRecordSchema,
  CreateInboxItemResponseSchema,
  TimelinePageSchema,
  TxtbxInspectionSchema,
  TxtbxRunResultSchema,
} from "@txtbx/protocol";
import type { ProjectRecord } from "@txtbx/protocol";
import {
  createMemoryStorage,
  createScriptedDemoModels,
  DEMO_MODEL,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type { TxtbxRuntime } from "@txtbx/runtime-pi";
import { expect, it, vi } from "vite-plus/test";
import { startDaemon } from "../src/daemon.ts";
import { openCliDaemon } from "../src/main.ts";

const runCli = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

it("persists the registry and isolates project tasks, works, surfaces, and timeline across restart", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const stateDirectory = join(directory, "state");
  const firstRoot = join(directory, "first");
  const secondRoot = join(directory, "second");
  const alias = join(directory, "alias");
  const file = join(directory, "file");
  await Promise.all([mkdir(firstRoot), mkdir(secondRoot), writeFile(file, "not a directory")]);
  await symlink(firstRoot, alias, "dir");
  const start = async () => {
    const daemon = await openCliDaemon(["--fake", "--port", "0", "--state-dir", stateDirectory]);
    onTestFinished(daemon.close);
    return daemon;
  };
  const daemon = await start();
  expect(await listProjects(daemon.url)).toEqual([]);
  for (const root of [file, join(directory, "missing"), ".", ""]) {
    expect((await post(daemon.url, "/projects", { name: "Invalid", root })).status).toBe(400);
  }
  expect((await post(daemon.url, "/projects", { name: " ", root: firstRoot })).status).toBe(400);
  const submissions = await Promise.all([
    post(daemon.url, "/projects", { name: "First", root: firstRoot }),
    post(daemon.url, "/projects", { name: "Alias", root: alias }),
  ]);
  expect(submissions.map(({ status }) => status).sort((left, right) => left - right)).toEqual([
    201, 400,
  ]);
  const first = parseWire(
    ProjectRecordSchema,
    await submissions.find(({ status }) => status === 201)?.json(),
  );
  expect(first.root).toBe(await realpath(firstRoot));
  const secondResponse = await post(daemon.url, "/projects", { name: "Second", root: secondRoot });
  expect(secondResponse.status).toBe(201);
  const second = parseWire(ProjectRecordSchema, await secondResponse.json());
  expect(second.id).not.toBe(first.id);
  expect(await listProjects(daemon.url)).toEqual([first, second]);
  expect((await readdir(stateDirectory)).sort()).toEqual(["daemon.lock", "projects.json"]);

  for (const endpoint of [
    "snapshot",
    "events",
    "tasks",
    "inbox",
    "timeline",
    "works/unknown/timeline",
  ]) {
    expect((await fetch(`${daemon.url}/projects/unknown/${endpoint}`)).status).toBe(404);
    expect((await fetch(`${daemon.url}/${endpoint}`)).status).toBe(404);
  }
  expect((await post(daemon.url, "/run", { prompt: "No legacy route" })).status).toBe(404);
  expect(
    (await post(daemon.url, "/projects/unknown/run", { prompt: "No such project" })).status,
  ).toBe(404);

  const firstUrl = `${daemon.url}/projects/${first.id}`;
  const secondUrl = `${daemon.url}/projects/${second.id}`;
  const [firstSnapshot, firstTasks] = await Promise.all([
    inspect(firstUrl),
    getJson(`${firstUrl}/tasks`),
  ]);
  expect(firstSnapshot.cwd).toBe(first.root);
  expect(firstTasks).toEqual([]);
  const run = await post(firstUrl, "/run", { prompt: "Inspect the first project" });
  expect(run.status).toBe(200);
  const result = parseWire(TxtbxRunResultSchema, await run.json());
  expect(result.status, result.reason).toBe("done");
  const [workId] = Object.keys(result.ledger.works);
  expect(workId).toBeDefined();
  await expect
    .poll(async () => Object.keys((await inspect(firstUrl)).surfaces), { timeout: 5000 })
    .toHaveLength(1);
  const updated = await inspect(firstUrl);
  const [surfaceId] = Object.keys(updated.surfaces);
  expect(updated.ledger.works[workId]?.status).toBe("completed");
  const submission = { title: "Only in first", creationKey: "same-key", type: "proposal" };
  const proposalResponse = await post(firstUrl, "/inbox", submission);
  expect(proposalResponse.status).toBe(201);
  const proposal = parseWire(CreateInboxItemResponseSchema, await proposalResponse.json());
  expect(await getJson(`${firstUrl}/inbox`)).toEqual([proposal]);
  expect((await fetch(`${firstUrl}/works/${workId}/timeline`)).status).toBe(200);
  const firstPage = parseWire(TimelinePageSchema, await getJson(`${firstUrl}/timeline`));
  expect(firstPage.events.map(({ item }) => item.type)).toContain("work");
  expect(firstPage.events.map(({ item }) => item.type)).toContain("inbox.item");
  expect(await getJson(`${secondUrl}/inbox`)).toEqual([]);
  expect((await post(secondUrl, "/invoke", { surfaceId, tool: "unknown" })).status).toBe(404);
  expect(await inspect(secondUrl)).toMatchObject({
    cwd: second.root,
    ledger: { inbox: {}, tasks: {}, works: {} },
    surfaces: {},
  });
  expect((await fetch(`${secondUrl}/works/${workId}/timeline`)).status).toBe(404);
  expect(parseWire(TimelinePageSchema, await getJson(`${secondUrl}/timeline`)).events).toEqual([]);
  const secondProposalResponse = await post(secondUrl, "/inbox", {
    ...submission,
    title: "Only in second",
  });
  expect(secondProposalResponse.status).toBe(201);
  const secondProposal = parseWire(
    CreateInboxItemResponseSchema,
    await secondProposalResponse.json(),
  );
  expect(secondProposal.id).not.toBe(proposal.id);
  expect(await getJson(`${secondUrl}/inbox`)).toEqual([secondProposal]);
  await access(join(stateDirectory, "projects", `${first.id}.sqlite`));
  await access(join(stateDirectory, "projects", `${second.id}.sqlite`));
  expect(await readdir(firstRoot)).toEqual([]);
  expect(await readdir(secondRoot)).toEqual([]);

  await daemon.close();
  const restarted = await start();
  expect(await listProjects(restarted.url)).toEqual([first, second]);
  expect((await post(restarted.url, "/projects", { name: "Duplicate", root: alias })).status).toBe(
    400,
  );
  expect(await getJson(`${restarted.url}/projects/${first.id}/inbox`)).toEqual([proposal]);
  expect((await inspect(`${restarted.url}/projects/${first.id}`)).ledger.works).toEqual(
    updated.ledger.works,
  );
  expect(await getJson(`${restarted.url}/projects/${second.id}/inbox`)).toEqual([secondProposal]);
});

it("reopens a project with running work at daemon startup without an API request", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const stateDirectory = join(directory, "state");
  const root = join(directory, "project");
  await mkdir(root);
  async function start(slow: boolean) {
    let runtime: TxtbxRuntime | undefined;
    const daemon = await startDaemon({
      stateDirectory,
      port: 0,
      async openMainChat() {
        throw new Error("unexpected main chat open");
      },
      async openRuntime(project, databasePath) {
        runtime = await openTxtbxRuntime({
          storage: await openNodeSqliteStorage(databasePath),
          cwd: project.root,
          models: createScriptedDemoModels(slow ? { tokensPerSecond: 110 } : {}),
          orchestratorModel: DEMO_MODEL,
          resume: "on_run",
        });
        return runtime;
      },
    });
    onTestFinished(daemon.close);
    return { ...daemon, runtime: () => runtime };
  }
  const original = await start(true);
  const registration = await post(original.url, "/projects", { name: "Recovery", root });
  const project = parseWire(ProjectRecordSchema, await registration.json());
  const run = await post(`${original.url}/projects/${project.id}`, "/run", {
    prompt: "Start work",
  });
  const result = parseWire(TxtbxRunResultSchema, await run.json());
  expect(result).toMatchObject({
    status: "done",
    answer: expect.stringContaining("Worker started"),
  });
  const [workId] = Object.keys(result.ledger.works);
  expect(result.ledger.works[workId]?.status).toBe("running");
  await original.close();

  const restarted = await start(false);
  await expect
    .poll(async () => (await restarted.runtime()?.timeline.page())?.events.at(-1)?.item)
    .toMatchObject({
      type: "orchestrator.message",
      text: expect.stringContaining("Demo complete"),
    });
  const recovered = await restarted.runtime()?.inspect();
  expect(recovered?.ledger.works).toMatchObject({
    [workId]: { status: "completed", report: { status: "completed" } },
  });
  expect(Object.keys(recovered?.ledger.works ?? {})).toEqual([workId]);
});

it("rejects a state directory inside a project at registration and startup, even through a symlink", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const root = join(directory, "workspace");
  const stateDirectory = join(root, "state");
  const stateAlias = join(directory, "state-alias");
  await mkdir(stateDirectory, { recursive: true });
  await symlink(stateDirectory, stateAlias, "dir");
  const start = () => openCliDaemon(["--port", "0", "--state-dir", stateAlias]);
  const daemon = await start();
  onTestFinished(daemon.close);
  for (const invalidRoot of [root, stateDirectory]) {
    const response = await post(daemon.url, "/projects", { name: "Workspace", root: invalidRoot });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: `daemon state directory ${stateDirectory} must not be inside project root ${invalidRoot}`,
    });
  }
  expect(await listProjects(daemon.url)).toEqual([]);
  await daemon.close();

  await writeFile(join(stateDirectory, "projects.json"), JSON.stringify([savedProject(root)]));
  await expect(start()).rejects.toThrow("must not be inside project root");
  expect((await readdir(stateDirectory)).sort()).toEqual(["installation-id", "projects.json"]);
});

it("locks the canonical state directory until the daemon shuts down", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const stateDirectory = join(directory, "state");
  const stateAlias = join(directory, "state-alias");
  const args = ["--port", "0", "--state-dir"];
  const first = await openCliDaemon([...args, stateDirectory]);
  onTestFinished(first.close);
  expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
  await symlink(stateDirectory, stateAlias, "dir");
  await expect(openCliDaemon([...args, stateAlias])).rejects.toThrow(
    `daemon state directory is already locked: ${join(stateDirectory, "daemon.lock")}`,
  );
  expect(await getJson(`${first.url}/health`)).toEqual({ ok: true });
  await first.close();
  await chmod(stateDirectory, 0o755);
  const second = await openCliDaemon([...args, stateAlias]);
  onTestFinished(second.close);
  expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
  expect(await getJson(`${second.url}/health`)).toEqual({ ok: true });
});

it("releases the state lock if the daemon fails to bind", async ({ onTestFinished }) => {
  const directory = await temporaryDirectory(onTestFinished);
  const first = await openCliDaemon(["--port", "0", "--state-dir", join(directory, "first")]);
  onTestFinished(first.close);
  const secondState = join(directory, "second");
  await expect(
    openCliDaemon(["--port", new URL(first.url).port, "--state-dir", secondState]),
  ).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(await readdir(secondState)).toEqual(["installation-id"]);
});

it("rejects duplicate project IDs and relative roots in the registry at startup", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const stateDirectory = join(directory, "state");
  const registryPath = join(stateDirectory, "projects.json");
  await mkdir(stateDirectory);
  const project = savedProject(join(directory, "first"));
  const start = () => openCliDaemon(["--port", "0", "--state-dir", stateDirectory]);

  await writeFile(
    registryPath,
    JSON.stringify([project, { ...project, root: join(directory, "second") }]),
  );
  await expect(start()).rejects.toThrow(
    `duplicate project ID ${project.id} in registry: ${registryPath}`,
  );

  await writeFile(registryPath, JSON.stringify([{ ...project, root: "relative" }]));
  await expect(start()).rejects.toThrow(
    `project root must be absolute in registry ${registryPath}`,
  );
});

it("rejects a missing registry when project SQLite files exist", async ({ onTestFinished }) => {
  const directory = await temporaryDirectory(onTestFinished);
  const projectsDirectory = join(directory, "projects");
  await mkdir(projectsDirectory);
  await writeFile(join(projectsDirectory, "orphan.sqlite"), "");
  await expect(openCliDaemon(["--port", "0", "--state-dir", directory])).rejects.toThrow(
    `project registry is missing: ${join(directory, "projects.json")} (project SQLite files exist)`,
  );
});

it("refuses to open a project whose root was swapped for a symlink", async ({ onTestFinished }) => {
  const directory = await temporaryDirectory(onTestFinished);
  const root = join(directory, "root");
  const moved = join(directory, "moved");
  const target = join(directory, "target");
  const stateDirectory = join(directory, "state");
  await Promise.all([mkdir(root), mkdir(target)]);
  const daemon = await openCliDaemon(["--fake", "--port", "0", "--state-dir", stateDirectory]);
  onTestFinished(daemon.close);
  const response = await post(daemon.url, "/projects", { name: "Workspace", root });
  expect(response.status).toBe(201);
  const project = parseWire(ProjectRecordSchema, await response.json());
  await rename(root, moved);
  await symlink(target, root, "dir");

  const projectUrl = `${daemon.url}/projects/${project.id}`;
  const blocked = await fetch(`${projectUrl}/snapshot`);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toEqual({
    error: `project root no longer resolves to the registered directory: ${root}`,
  });
  await expect(
    access(join(stateDirectory, "projects", `${project.id}.sqlite`)),
  ).rejects.toMatchObject({
    code: "ENOENT",
  });

  await rm(root);
  await rename(moved, root);
  expect((await inspect(projectUrl)).cwd).toBe(root);
});

it("opens each runtime once on demand and closes all opened runtimes on shutdown", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const roots = [join(directory, "one"), join(directory, "two"), join(directory, "unused")];
  await Promise.all(roots.map((root) => mkdir(root)));
  const closes = new Map<string, () => Promise<void>>();
  const openRuntime = vi.fn(async (project: ProjectRecord) => {
    const runtime = await openTxtbxRuntime({
      storage: createMemoryStorage(),
      models: createScriptedDemoModels(),
      cwd: project.root,
      orchestratorModel: DEMO_MODEL,
      resume: "on_run",
    });
    closes.set(project.id, vi.spyOn(runtime, "close"));
    return runtime;
  });
  const daemon = await startDaemon({
    stateDirectory: join(directory, "state"),
    port: 0,
    openRuntime,
    async openMainChat() {
      throw new Error("unexpected main chat open");
    },
  });
  onTestFinished(daemon.close);
  for (const root of roots) {
    expect((await post(daemon.url, "/projects", { name: root, root })).status).toBe(201);
  }
  const [first, second] = await listProjects(daemon.url);
  expect(await getJson(`${daemon.url}/health`)).toEqual({ ok: true });
  expect(openRuntime).not.toHaveBeenCalled();

  const firstUrl = `${daemon.url}/projects/${first.id}`;
  const secondUrl = `${daemon.url}/projects/${second.id}`;
  await Promise.all([inspect(firstUrl), getJson(`${firstUrl}/tasks`), inspect(secondUrl)]);
  await inspect(firstUrl);
  expect(openRuntime).toHaveBeenCalledTimes(2);
  expect([...closes.keys()]).toEqual(expect.arrayContaining([first.id, second.id]));
  await Promise.all([daemon.close(), daemon.close()]);
  for (const close of closes.values()) {
    expect(close).toHaveBeenCalledTimes(1);
  }
});

it("lists and adds projects from the CLI", async ({ onTestFinished }) => {
  const directory = await temporaryDirectory(onTestFinished);
  const daemon = await openCliDaemon([
    "--fake",
    "--port",
    "0",
    "--state-dir",
    join(directory, "state"),
  ]);
  onTestFinished(daemon.close);
  const workspace = join(directory, "workspace");
  const target = join(directory, "target");
  const nested = join(target, "nested");
  const alias = join(workspace, "alias");
  await Promise.all([mkdir(workspace), mkdir(nested, { recursive: true })]);
  await symlink(nested, alias, "dir");
  const cli = projectCli(daemon.url, workspace);
  expect(JSON.parse((await cli("projects")).stdout)).toEqual([]);
  const added = await cli("project", "add", "My project", ".");
  const project = parseWire(ProjectRecordSchema, JSON.parse(added.stdout));
  expect(project).toMatchObject({ name: "My project", root: workspace });
  const throughAlias = await cli("project", "add", "Through symlink", `${alias}${sep}..`);
  const linkedProject = parseWire(ProjectRecordSchema, JSON.parse(throughAlias.stdout));
  expect(linkedProject.root).toBe(target);
  expect(JSON.parse((await cli("projects")).stdout)).toEqual([project, linkedProject]);
});

it("requires an explicit project for daemon runtime commands", async ({ onTestFinished }) => {
  const directory = await temporaryDirectory(onTestFinished);
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const daemon = await openCliDaemon([
    "--fake",
    "--port",
    "0",
    "--state-dir",
    join(directory, "state"),
  ]);
  onTestFinished(daemon.close);
  const response = await post(daemon.url, "/projects", { name: "Workspace", root: workspace });
  expect(response.status).toBe(201);
  const project = parseWire(ProjectRecordSchema, await response.json());
  const cli = projectCli(daemon.url, workspace);
  await expect(cli("tasks")).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("require --project <id>"),
  });
  expect(JSON.parse((await cli("tasks", "--project", project.id)).stdout)).toEqual([]);
});

it("runs the main chat from the CLI without a project or local state", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const state = join(directory, "state");
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const daemon = await openCliDaemon(["--fake", "--port", "0", "--state-dir", state]);
  onTestFinished(daemon.close);
  expect(await readdir(state)).toEqual(["daemon.lock"]);
  const cli = (daemonUrl: string | undefined, ...args: Array<string>) =>
    runCli(
      process.execPath,
      [cliPath, "main", "--json", ...args, "Which projects are registered?"],
      {
        cwd: workspace,
        env: { ...process.env, TXTBX_DAEMON_URL: daemonUrl },
      },
    );
  await expect(cli(undefined)).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("main requires --daemon-url"),
  });
  await expect(cli(daemon.url, "--project", "not-for-main")).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringContaining("main does not take --project"),
  });
  const result = parseWire(
    TxtbxRunResultSchema,
    JSON.parse((await cli(daemon.url, "--request-id", "main-cli")).stdout),
  );
  expect(result).toMatchObject({ status: "done", answer: "Demo project list:\n[]", surfaces: {} });
  await access(join(state, "main.sqlite"));
  expect(await readdir(workspace)).toEqual([]);
});

it("rejects local credential state inside the workspace, including unresolved symlink descendants", async ({
  onTestFinished,
}) => {
  const directory = await temporaryDirectory(onTestFinished);
  const workspace = join(directory, "workspace");
  const alias = join(directory, "alias");
  await mkdir(workspace);
  await symlink(workspace, alias, "dir");
  for (const [cwd, stateDirectory] of [
    [workspace, ".txtbx"],
    [workspace, workspace],
    [workspace, join(alias, "missing", "state")],
    [alias, join(workspace, "missing")],
  ]) {
    await expect(
      runCli(process.execPath, [cliPath, "inspect", "--cwd", cwd, "--state-dir", stateDirectory], {
        cwd: workspace,
        env: { ...process.env, TXTBX_DAEMON_URL: undefined },
      }),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`must be outside workspace ${workspace}`),
    });
  }
  expect(await readdir(workspace)).toEqual([]);
});

function projectCli(daemonUrl: string, cwd: string) {
  return (...args: Array<string>) =>
    runCli(process.execPath, [cliPath, ...args, "--json"], {
      cwd,
      env: { ...process.env, TXTBX_DAEMON_URL: daemonUrl },
    });
}

async function temporaryDirectory(onFinish: (cleanup: () => Promise<void>) => void) {
  const directory = await mkdtemp(join(tmpdir(), "txtbx-projects-"));
  onFinish(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}

function savedProject(root: string): ProjectRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Workspace",
    root,
    createdAt: "2026-12-28T00:00:00.000Z",
  };
}

function post(url: string, path: string, body: object) {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function getJson(url: string) {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  return parseWire(JsonValueSchema, await response.json());
}

async function listProjects(url: string) {
  return parseWire(ListProjectsResponseSchema, await getJson(`${url}/projects`));
}

async function inspect(projectUrl: string) {
  return parseWire(TxtbxInspectionSchema, await getJson(`${projectUrl}/snapshot`));
}
