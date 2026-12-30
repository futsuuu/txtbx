#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { DEFAULT_CAPABILITY_POLICY, isJsonValue } from "@txtbx/core";
import type {
  CapabilityPolicy,
  JsonObject,
  ModelRef,
  TaskRecord,
  ThinkingLevel,
} from "@txtbx/protocol";
import {
  createScriptedDemoModels,
  DEMO_MODEL,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type { TxtbxRuntime } from "@txtbx/runtime-pi";
import {
  capabilityResultToOpenUiToolResult,
  openUiRequestToInvocation,
} from "@txtbx/surface-openui";
import { defaultPiAuthPath, FileCredentialStore, nodeAuthContext } from "./auth.ts";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, startDaemon } from "./daemon.ts";
import { createDaemonClient } from "./daemon-client.ts";
import type { TxtbxClient } from "./daemon-client.ts";

type Options = {
  command: "run" | "abort" | "inspect" | "invoke" | "tasks" | "daemon" | "help";
  host: string;
  port: number;
  daemonUrl?: string;
  prompt: string;
  cwd: string;
  databasePath: string;
  orchestratorModel: ModelRef;
  workerModel: ModelRef;
  orchestratorThinkingLevel?: ThinkingLevel;
  workerThinkingLevel?: ThinkingLevel;
  authPath: string;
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

  if (options.command === "run" && options.prompt.trim().length === 0) {
    throw new UsageError("run requires a prompt");
  }
  if (
    options.command === "invoke" &&
    (options.surfaceId === undefined || options.toolName === undefined)
  ) {
    throw new UsageError("invoke requires --surface <id> and --tool <name>");
  }

  const daemonUrl = options.daemonUrl ?? process.env.TXTBX_DAEMON_URL;
  if (options.command !== "daemon" && daemonUrl !== undefined) {
    return runClientCommand(options, createDaemonClient(daemonUrl), `daemon=${daemonUrl}`);
  }

  if (options.command === "abort") {
    throw new UsageError("abort requires --daemon-url or TXTBX_DAEMON_URL");
  }

  if (options.command === "daemon") {
    return runDaemon(options);
  }

  const runtime = await openRuntime(options);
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
  const runtime = await openRuntime(options);
  try {
    const daemon = await startDaemon(runtime, options);
    if (!daemon.loopback) {
      process.stderr.write(
        "[txtbx] Warning: the daemon API is unauthenticated and bound to a non-loopback address.\n",
      );
    }
    process.stdout.write(`[txtbx] daemon listening at ${daemon.url}\n`);
    let closing: Promise<void> | undefined;
    return { close: () => (closing ??= close()) };

    async function close(): Promise<void> {
      try {
        await daemon.close();
      } finally {
        await runtime.close();
      }
    }
  } catch (error) {
    await runtime.close();
    throw error;
  }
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
    if (options.json) {
      printJson(result);
    } else {
      process.stdout.write(
        `${result.answer || `(${result.status}: ${result.reason ?? "no answer"})`}\n`,
      );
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
      process.stdout.write(tasks.length === 0 ? "No tasks.\n" : formatTasks(tasks));
    }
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
          `tasks: ${Object.keys(inspection.ledger.tasks).length}`,
          `works: ${Object.keys(inspection.ledger.works).length}`,
          `surfaces: ${Object.keys(inspection.surfaces).length}`,
          `pending approvals: ${Object.values(inspection.ledger.approvals).filter((approval) => approval.status === "pending").length}`,
          `live Pi tasks: ${inspection.liveTasks}`,
          `queued submissions: ${inspection.queuedSubmissions}`,
          "",
        ].join("\n"),
      );
      process.stdout.write(formatTasks(Object.values(inspection.ledger.tasks)));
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
    run: (prompt, options) => runtime.run(prompt, options),
    abort: () => runtime.abort(),
    inspect: () => runtime.inspect(),
    listTasks: () => runtime.listTasks(),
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

async function openRuntime(options: Options): Promise<TxtbxRuntime> {
  await mkdir(dirname(options.databasePath), { recursive: true });
  const storage = await openNodeSqliteStorage(options.databasePath);
  const models = options.fake
    ? createScriptedDemoModels(options.command === "daemon" ? { tokensPerSecond: 140 } : {})
    : builtinModels({
        credentials: new FileCredentialStore(options.authPath),
        authContext: nodeAuthContext,
      });
  const policy: CapabilityPolicy = options.readOnly
    ? {
        ...DEFAULT_CAPABILITY_POLICY,
        allowedWorkerCapabilities: ["read"],
        defaultWorkerCapabilities: ["read"],
      }
    : DEFAULT_CAPABILITY_POLICY;

  return openTxtbxRuntime({
    storage,
    models,
    cwd: options.cwd,
    orchestratorModel: options.fake ? DEMO_MODEL : options.orchestratorModel,
    workerModel: options.fake ? DEMO_MODEL : options.workerModel,
    ...(options.orchestratorThinkingLevel === undefined
      ? {}
      : { orchestratorThinkingLevel: options.orchestratorThinkingLevel }),
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { workerThinkingLevel: options.workerThinkingLevel }),
    policy,
    resume: options.command === "daemon" ? "on_run" : options.command === "run",
    onReport: (report) => {
      process.stderr.write(`[txtbx report] ${report.kind}: ${String(report.error)}\n`);
    },
  });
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
    first === "abort" ||
    first === "inspect" ||
    first === "invoke" ||
    first === "tasks" ||
    first === "daemon"
  ) {
    command = first;
    args.shift();
  } else if (first === "help" || first === "--help" || first === "-h") {
    command = "help";
    args.shift();
  }

  const cwd = resolve(process.cwd());
  const options: Options = {
    command,
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    prompt: "",
    cwd,
    databasePath: join(cwd, ".txtbx", "state.sqlite"),
    orchestratorModel: parseModel(process.env.TXTBX_MODEL ?? "openai/gpt-6.2-sol"),
    workerModel: parseModel(
      process.env.TXTBX_WORKER_MODEL ?? process.env.TXTBX_MODEL ?? "openai/gpt-6.2-sol",
    ),
    authPath: defaultPiAuthPath(),
    fake: false,
    readOnly: false,
    json: false,
    argumentsJson: "{}",
  };
  const promptParts: Array<string> = [];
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
        options.cwd = resolve(next());
        if (!explicitDatabasePath) {
          options.databasePath = join(options.cwd, ".txtbx", "state.sqlite");
        }
        break;
      case "--db":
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
      case "--auth-file":
        options.authPath = resolve(next());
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
        promptParts.push(...args.slice(index + 1));
        index = args.length;
        break;
      default:
        if (arg.startsWith("--")) {
          throw new UsageError(`unknown option: ${arg}`);
        }
        promptParts.push(arg);
    }
  }
  options.prompt = promptParts.join(" ");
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

function formatTasks(tasks: ReadonlyArray<TaskRecord>): string {
  return tasks.map(({ id, title, status }) => `- ${id}: ${title} (${status})\n`).join("");
}

function formatModel(model: ModelRef): string {
  return `${model.provider}/${model.modelId}`;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function helpText(): string {
  return `txtbx — headless Pi Durable harness prototype

Usage:
  txtbx run [options] <prompt>
  txtbx abort --daemon-url <url> [--json]
  txtbx inspect [options]
  txtbx tasks [options]
  txtbx invoke --surface <id> --tool <name> [--args '<json>'] [options]
  txtbx daemon [--host <addr>] [--port <n>] [options]

Options:
  --daemon-url <url>       Use a daemon for run/abort/inspect/tasks/invoke (or TXTBX_DAEMON_URL)
  --host <addr>            Daemon bind address (default: ${DEFAULT_DAEMON_HOST})
  --port <n>               Daemon port (default: ${DEFAULT_DAEMON_PORT})
  --cwd <dir>              Worker root directory (default: current directory)
  --db <path>              SQLite state path (default: <cwd>/.txtbx/state.sqlite)
  --model <provider/id>    Orchestrator model (default: openai/gpt-6.2-sol)
  --worker-model <id>      Worker model (default: orchestrator model)
  --thinking <level>       Orchestrator thinking level
  --worker-thinking <lvl>  Worker thinking level
  --auth-file <path>       Pi auth.json path (default: ~/.pi/agent/auth.json)
  --read-only              Workers may only use read, confined to the txtbx root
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
