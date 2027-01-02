#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { DEFAULT_CAPABILITY_POLICY, isJsonValue } from "@txtbx/core";
import type {
  CapabilityPolicy,
  CreateProjectRequest,
  InboxItem,
  JsonObject,
  ModelRef,
  ThinkingLevel,
  TxtbxRunResult,
} from "@txtbx/protocol";
import {
  createScriptedDemoModels,
  DEMO_MODEL,
  openMainChatRuntime,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type { MainInboxPort, TxtbxConversationOptions, TxtbxRuntime } from "@txtbx/runtime-pi";
import {
  capabilityResultToOpenUiToolResult,
  openUiRequestToInvocation,
} from "@txtbx/surface-openui";
import { FileCredentialStore, nodeAuthContext } from "./auth.ts";
import { AuthService } from "./auth-service.ts";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, startDaemon } from "./daemon.ts";
import { createDaemonClient } from "./daemon-client.ts";
import type { TxtbxClient } from "./daemon-client.ts";
import { loadInstallationId } from "./installation-id.ts";
import { canonicalPath, defaultStateDirectory, stateIsInsideRoot } from "./state-directory.ts";

type Options = {
  command:
    | "run"
    | "main"
    | "abort"
    | "inspect"
    | "invoke"
    | "tasks"
    | "inbox"
    | "main-inbox"
    | "projects"
    | "project-add"
    | "daemon"
    | "help";
  host: string;
  port: number;
  daemonUrl?: string;
  projectId?: string;
  projectRegistration?: CreateProjectRequest;
  stateDirectory: string;
  prompt: string;
  cwd: string;
  databasePath: string;
  orchestratorModel: ModelRef;
  workerModel: ModelRef;
  orchestratorThinkingLevel?: ThinkingLevel;
  workerThinkingLevel?: ThinkingLevel;
  fake: boolean;
  readOnly: boolean;
  json: boolean;
  requestId?: string;
  surfaceId?: string;
  toolName?: string;
  argumentsJson: string;
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

async function main(argv: Array<string>): Promise<number> {
  const options = parseOptions(argv);
  if (options.command === "help") {
    process.stdout.write(helpText());
    return 0;
  }

  if (
    (options.command === "run" || options.command === "main") &&
    options.prompt.trim().length === 0
  ) {
    throw new UsageError(`${options.command} requires a prompt`);
  }
  if (
    options.command === "invoke" &&
    (options.surfaceId === undefined || options.toolName === undefined)
  ) {
    throw new UsageError("invoke requires --surface <id> and --tool <name>");
  }

  if (options.command === "daemon") {
    return runDaemon(options);
  }

  const daemonUrl = options.daemonUrl ?? process.env.TXTBX_DAEMON_URL;
  if (options.command === "main" || options.command === "main-inbox") {
    if (daemonUrl === undefined) {
      throw new UsageError(`${options.command} requires --daemon-url or TXTBX_DAEMON_URL`);
    }
    if (options.projectId !== undefined) {
      throw new UsageError(`${options.command} does not take --project`);
    }
    const client = createDaemonClient(daemonUrl);
    if (options.command === "main-inbox") {
      printInbox(await client.listMainInbox(), options.json);
      return 0;
    }
    const result = await client.runMain(options.prompt, options.requestId);
    printRunAnswer(result, options.json);
    return result.status === "done" ? 0 : 1;
  }
  if (daemonUrl !== undefined) {
    const client = createDaemonClient(daemonUrl);
    if (options.command === "projects") {
      const projects = await client.listProjects();
      if (options.json) {
        printJson(projects);
      } else {
        process.stdout.write(
          projects.length === 0
            ? "No projects.\n"
            : projects.map(({ id, name, root }) => `${id}\t${name}\t${root}\n`).join(""),
        );
      }
      return 0;
    }
    if (options.projectRegistration !== undefined) {
      const project = await client.createProject(options.projectRegistration);
      if (options.json) {
        printJson(project);
      } else {
        process.stdout.write(`${project.id}\t${project.name}\t${project.root}\n`);
      }
      return 0;
    }
    if (options.projectId === undefined || options.projectId.trim() === "") {
      throw new UsageError("daemon runtime commands require --project <id>");
    }
    return runClientCommand(
      options,
      client.forProject(options.projectId),
      `daemon=${daemonUrl} project=${options.projectId}`,
    );
  }

  if (
    options.command === "abort" ||
    options.command === "projects" ||
    options.command === "project-add"
  ) {
    const command = options.command === "project-add" ? "project add" : options.command;
    throw new UsageError(`${command} requires --daemon-url or TXTBX_DAEMON_URL`);
  }
  if (options.projectId !== undefined) {
    throw new UsageError("--project requires --daemon-url or TXTBX_DAEMON_URL");
  }

  if (!options.fake) {
    const [cwd, stateDirectory] = await Promise.all([
      canonicalPath(options.cwd),
      canonicalPath(options.stateDirectory),
    ]);
    if (stateIsInsideRoot(stateDirectory, cwd)) {
      throw new UsageError(`state directory ${stateDirectory} must be outside workspace ${cwd}`);
    }
    options.cwd = cwd;
    options.stateDirectory = stateDirectory;
  }

  const { models } = createCliModels(options);
  const runtime = await openRuntime(options, models, options.cwd, options.databasePath);
  try {
    return await runClientCommand(options, localClient(runtime), `db=${options.databasePath}`);
  } finally {
    await runtime.close();
  }
}

export function openCliDaemon(argv: Array<string>) {
  return openConfiguredDaemon(parseOptions(["daemon", ...argv]));
}

async function openConfiguredDaemon(options: Options) {
  options.stateDirectory = await canonicalPath(options.stateDirectory);
  const { models, credentials } = createCliModels(options);
  const daemon = await startDaemon({
    host: options.host,
    port: options.port,
    stateDirectory: options.stateDirectory,
    async openAuth() {
      const installationId = options.fake
        ? randomUUID()
        : await loadInstallationId(options.stateDirectory);
      return new AuthService(models, credentials, installationId);
    },
    openRuntime: (project, databasePath, mainInbox) =>
      openRuntime(options, models, project.root, databasePath, mainInbox),
    async openMainChat(databasePath, projects) {
      return openMainChatRuntime(
        await conversationOptions(options, models, dirname(databasePath), databasePath),
        projects,
      );
    },
  });
  if (!daemon.loopback) {
    process.stderr.write(
      "[txtbx] Warning: the daemon API is unauthenticated and bound to a non-loopback address.\n",
    );
  }
  process.stdout.write(`[txtbx] daemon listening at ${daemon.url}\n`);
  return daemon;
}

async function runDaemon(options: Options): Promise<number> {
  const daemon = await openConfiguredDaemon(options);
  let stop: (() => void) | undefined;
  try {
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    await stopped;
    return 0;
  } finally {
    if (stop !== undefined) {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    await daemon.close();
  }
}

async function runClientCommand(
  options: Options,
  client: TxtbxClient,
  target: string,
): Promise<number> {
  if (options.command === "run") {
    const result = await client.run(
      options.prompt,
      options.requestId === undefined ? {} : { requestId: options.requestId },
    );
    printRunAnswer(result, options.json);
    if (!options.json) {
      const workRecords = Object.values(result.ledger.works);
      const surfaces = Object.values(result.surfaces);
      process.stdout.write(
        `\n[txtbx] works=${workRecords.length} surfaces=${surfaces.length} ${target}\n`,
      );
      for (const { work, status } of workRecords) {
        process.stdout.write(`- ${work.id}: ${status} (${work.capabilities.join(",")})\n`);
      }
      for (const surface of surfaces) {
        process.stdout.write(`- ${surface.id}: ${surface.format}@${surface.version}\n`);
      }
    }
    return result.status === "done" ? 0 : 1;
  }

  if (options.command === "abort") {
    const result = await client.abort();
    if (options.json) {
      printJson(result);
    } else {
      process.stdout.write(result.status === "aborted" ? "Aborted.\n" : "Nothing was running.\n");
    }
    return 0;
  }

  if (options.command === "tasks") {
    const tasks = await client.listTasks();
    if (options.json) {
      printJson(tasks);
    } else {
      process.stdout.write(tasks.length === 0 ? "No tasks.\n" : formatRecords(tasks));
    }
    return 0;
  }

  if (options.command === "inbox") {
    printInbox(await client.listInbox(), options.json);
    return 0;
  }

  if (options.command === "inspect") {
    const inspection = await client.inspect();
    if (options.json) {
      printJson(inspection);
    } else {
      process.stdout.write(
        [
          `root: ${inspection.rootConversationId}`,
          `cwd: ${inspection.cwd}`,
          `orchestrator: ${formatModel(inspection.orchestratorModel)}`,
          `worker (invocation default): ${formatModel(inspection.workerModel)}`,
          `inbox: ${Object.keys(inspection.ledger.inbox).length}`,
          `tasks: ${Object.keys(inspection.ledger.tasks).length}`,
          `works: ${Object.keys(inspection.ledger.works).length}`,
          `surfaces: ${Object.keys(inspection.surfaces).length}`,
          `pending approvals: ${Object.values(inspection.ledger.approvals).filter((approval) => approval.status === "pending").length}`,
          `live Pi tasks: ${inspection.liveTasks}`,
          `queued submissions: ${inspection.queuedSubmissions}`,
          "",
        ].join("\n"),
      );
      process.stdout.write(formatRecords(Object.values(inspection.ledger.tasks)));
    }
    return 0;
  }

  const result = await client.invoke(
    options.surfaceId ?? "",
    options.toolName ?? "",
    parseJsonObject(options.argumentsJson),
  );
  printJson(options.json ? result : capabilityResultToOpenUiToolResult(result));
  return result.status === "completed" ? 0 : 1;
}

function localClient(runtime: TxtbxRuntime): TxtbxClient {
  return {
    run: (prompt, options) => runtime.run(prompt, { ...options, waitForIdle: true }),
    abort: () => runtime.abort(),
    inspect: () => runtime.inspect(),
    listTasks: () => runtime.listTasks(),
    listInbox: () => runtime.listInbox(),
    async invoke(surfaceId, toolName, args) {
      const inspection = await runtime.inspect();
      const artifact = Object.hasOwn(inspection.surfaces, surfaceId)
        ? inspection.surfaces[surfaceId]
        : undefined;
      if (artifact === undefined) {
        throw new UsageError(`unknown surface: ${surfaceId}`);
      }
      return runtime.invokeSurfaceCapability(
        openUiRequestToInvocation(artifact, {
          invocationId: randomUUID(),
          toolName,
          arguments: args,
        }),
      );
    },
  };
}

function createCliModels(options: Options) {
  const credentials = options.fake
    ? new InMemoryCredentialStore()
    : new FileCredentialStore(join(options.stateDirectory, "auth.json"));
  const models = options.fake
    ? createScriptedDemoModels({
        credentials,
        ...(options.command === "daemon" ? { tokensPerSecond: 140 } : {}),
      })
    : builtinModels({ credentials, authContext: nodeAuthContext });
  return { models, credentials };
}

async function openRuntime(
  options: Options,
  models: Models,
  cwd: string,
  databasePath: string,
  mainInbox?: MainInboxPort,
): Promise<TxtbxRuntime> {
  const policy: CapabilityPolicy = options.readOnly
    ? {
        ...DEFAULT_CAPABILITY_POLICY,
        allowedWorkerCapabilities: ["read"],
        defaultWorkerCapabilities: ["read"],
      }
    : DEFAULT_CAPABILITY_POLICY;

  return openTxtbxRuntime({
    ...(await conversationOptions(options, models, cwd, databasePath)),
    workerModel: options.fake ? DEMO_MODEL : options.workerModel,
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { workerThinkingLevel: options.workerThinkingLevel }),
    policy,
    ...(mainInbox === undefined ? {} : { mainInbox }),
    resume: options.command === "daemon" ? "on_run" : options.command === "run",
  });
}

async function conversationOptions(
  options: Options,
  models: Models,
  cwd: string,
  databasePath: string,
): Promise<TxtbxConversationOptions> {
  await mkdir(dirname(databasePath), { recursive: true });
  return {
    storage: await openNodeSqliteStorage(databasePath),
    models,
    cwd,
    orchestratorModel: options.fake ? DEMO_MODEL : options.orchestratorModel,
    ...(options.orchestratorThinkingLevel === undefined
      ? {}
      : { orchestratorThinkingLevel: options.orchestratorThinkingLevel }),
    onReport: (report) => {
      process.stderr.write(`[txtbx report] ${report.kind}: ${String(report.error)}\n`);
    },
  };
}

function parseOptions(argv: Array<string>): Options {
  const args = [...argv];
  while (args[0] === "--") {
    args.shift();
  }
  let command: Options["command"] = "run";
  const first = args[0];
  if (
    first === "run" ||
    first === "main" ||
    first === "abort" ||
    first === "inspect" ||
    first === "invoke" ||
    first === "tasks" ||
    first === "inbox" ||
    first === "main-inbox" ||
    first === "projects" ||
    first === "daemon"
  ) {
    command = first;
    args.shift();
  } else if (first === "project" && args[1] === "add") {
    command = "project-add";
    args.splice(0, 2);
  } else if (first === "project") {
    throw new UsageError("usage: txtbx project add <name> <root>");
  } else if (first === "help" || first === "--help" || first === "-h") {
    command = "help";
    args.shift();
  }

  const cwd = resolve(process.cwd());
  const options: Options = {
    command,
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    stateDirectory: defaultStateDirectory(),
    prompt: "",
    cwd,
    databasePath: join(cwd, ".txtbx", "state.sqlite"),
    orchestratorModel: parseModel(process.env.TXTBX_MODEL ?? "openai/gpt-6.2-sol"),
    workerModel: parseModel(
      process.env.TXTBX_WORKER_MODEL ?? process.env.TXTBX_MODEL ?? "openai/gpt-6.2-sol",
    ),
    fake: false,
    readOnly: false,
    json: false,
    argumentsJson: "{}",
  };
  const positionals: Array<string> = [];
  let explicitDatabasePath = false;
  let explicitWorkerModel = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = () => {
      const value = args[index + 1];
      if (value === undefined) {
        throw new UsageError(`${arg} requires a value`);
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case "--daemon-url":
        options.daemonUrl = next();
        break;
      case "--project":
        options.projectId = next();
        break;
      case "--state-dir":
        options.stateDirectory = resolve(next());
        break;
      case "--host":
        options.host = next();
        if (options.host.trim().length === 0) {
          throw new UsageError("--host must not be empty");
        }
        break;
      case "--port":
        options.port = parsePort(next());
        break;
      case "--cwd":
        if (command === "daemon") {
          throw new UsageError("--cwd is local only; register a project root instead");
        }
        options.cwd = resolve(next());
        if (!explicitDatabasePath) {
          options.databasePath = join(options.cwd, ".txtbx", "state.sqlite");
        }
        break;
      case "--db":
        if (command === "daemon") {
          throw new UsageError("--db is local only; use --state-dir for daemon state");
        }
        options.databasePath = resolve(next());
        explicitDatabasePath = true;
        break;
      case "--model":
        options.orchestratorModel = parseModel(next());
        if (!explicitWorkerModel) {
          options.workerModel = options.orchestratorModel;
        }
        break;
      case "--worker-model":
        options.workerModel = parseModel(next());
        explicitWorkerModel = true;
        break;
      case "--thinking":
        options.orchestratorThinkingLevel = parseThinkingLevel(next());
        break;
      case "--worker-thinking":
        options.workerThinkingLevel = parseThinkingLevel(next());
        break;
      case "--request-id":
        options.requestId = next();
        break;
      case "--surface":
        options.surfaceId = next();
        break;
      case "--tool":
        options.toolName = next();
        break;
      case "--args":
        options.argumentsJson = next();
        break;
      case "--fake":
        options.fake = true;
        break;
      case "--read-only":
        options.readOnly = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.command = "help";
        break;
      case "--":
        positionals.push(...args.slice(index + 1));
        index = args.length;
        break;
      default:
        if (arg.startsWith("--")) {
          throw new UsageError(`unknown option: ${arg}`);
        }
        positionals.push(arg);
    }
  }
  if (options.command === "project-add") {
    const [name, root] = positionals;
    if (positionals.length !== 2 || !name.trim() || !root.trim()) {
      throw new UsageError("usage: txtbx project add <name> <root>");
    }
    // Leave symlinks and '..' for the daemon's filesystem to resolve.
    const prefix = cwd.endsWith(sep) ? cwd : `${cwd}${sep}`;
    options.projectRegistration = { name, root: isAbsolute(root) ? root : `${prefix}${root}` };
  }
  options.prompt = positionals.join(" ");
  return options;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65_535) {
    throw new UsageError("--port must be an integer between 0 and 65535");
  }
  return port;
}

function parseModel(value: string): ModelRef {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new UsageError(`model must be provider/modelId, got: ${value}`);
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

function parseThinkingLevel(value: string): ThinkingLevel {
  const level = THINKING_LEVELS.find((candidate) => candidate === value);
  if (level !== undefined) {
    return level;
  }
  throw new UsageError(`thinking level must be one of: ${THINKING_LEVELS.join(", ")}`);
}

function parseJsonObject(value: string): JsonObject {
  const parsed: unknown = JSON.parse(value);
  if (
    !isJsonValue(parsed) ||
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    throw new UsageError("--args must be a JSON object");
  }
  return parsed;
}

function formatRecords(
  records: ReadonlyArray<{ id: string; title: string; status: string }>,
): string {
  return records.map(({ id, title, status }) => `- ${id}: ${title} (${status})\n`).join("");
}

function printInbox(items: ReadonlyArray<InboxItem>, json: boolean): void {
  if (json) {
    printJson(items);
  } else {
    process.stdout.write(formatInbox(items));
  }
}

function formatInbox(items: ReadonlyArray<InboxItem>): string {
  if (items.length === 0) {
    return "Inbox is empty.\n";
  }
  return items
    .map(
      ({ id, type, status, title, body, statusReason, projectId, relatedId }) =>
        `- ${id} [${type}/${status}] ${title}\n` +
        (projectId === undefined ? "" : indent(`Project: ${projectId}`)) +
        (body === undefined ? "" : indent(body)) +
        (statusReason === undefined ? "" : indent(`Reason: ${statusReason}`)) +
        (relatedId === undefined ? "" : indent(`Related item: ${relatedId}`)),
    )
    .join("");
}

function indent(text: string): string {
  return `  ${text.replaceAll("\n", "\n  ")}\n`;
}

function formatModel(model: ModelRef): string {
  return `${model.provider}/${model.modelId}`;
}

function printRunAnswer(result: TxtbxRunResult, json: boolean): void {
  if (json) {
    printJson(result);
  } else {
    process.stdout.write(
      `${result.answer || `(${result.status}: ${result.reason ?? "no answer"})`}\n`,
    );
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function helpText(): string {
  return `txtbx — headless Pi Durable harness prototype

Usage:
  txtbx run [options] <prompt>
  txtbx main --daemon-url <url> [--json] [--request-id <id>] <prompt>
  txtbx abort --daemon-url <url> --project <id> [--json]
  txtbx inspect [options]
  txtbx tasks [options]
  txtbx inbox [options]
  txtbx main-inbox --daemon-url <url> [--json]
  txtbx invoke --surface <id> --tool <name> [--args '<json>'] [options]
  txtbx projects --daemon-url <url> [--json]
  txtbx project add <name> <root> --daemon-url <url> [--json]
  txtbx daemon [--host <addr>] [--port <n>] [--state-dir <dir>] [options]

Options:
  --daemon-url <url>       Use a daemon (or TXTBX_DAEMON_URL)
  --project <id>           Required for daemon run/abort/inspect/tasks/inbox/invoke
  --state-dir <dir>        Daemon state or local auth.json directory
                           (or TXTBX_STATE_DIR; default: $XDG_STATE_HOME/txtbx or ~/.local/state/txtbx)
  --host <addr>            Daemon bind address (default: ${DEFAULT_DAEMON_HOST})
  --port <n>               Daemon port (default: ${DEFAULT_DAEMON_PORT})
  --cwd <dir>              Local workspace root (default: current directory)
  --db <path>              Local SQLite state (default: <cwd>/.txtbx/state.sqlite)
  --model <provider/id>    Orchestrator model (default: openai/gpt-6.2-sol)
  --worker-model <id>      Worker model (default: orchestrator model)
  --thinking <level>       Orchestrator thinking level
  --worker-thinking <lvl>  Worker thinking level
  --read-only              Restrict worker coding tools to read inside the project root
  --fake                   Deterministic scripted demo model; no credentials/network
  --json                   Print JSON
  --request-id <id>        Deduplicate a run submission
`;
}

class UsageError extends Error {}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = error instanceof UsageError ? 2 : 1;
    },
  );
}
