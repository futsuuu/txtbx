import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_CAPABILITY_POLICY } from "@txtbx/core";
import type { CapabilityPolicy } from "@txtbx/protocol";
import {
  createMemoryStorage,
  createScriptedDemoModels,
  DEMO_MODEL,
  openTxtbxRuntime,
} from "@txtbx/runtime-pi";
import type { TxtbxRuntime } from "@txtbx/runtime-pi";
import { describe, expect, it } from "vite-plus/test";
import { startDaemon } from "../src/daemon.ts";

const runCli = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("txtbx daemon", () => {
  it("serves health and inspection and rejects invalid requests without starting model work", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    expect(daemon.loopback).toBe(true);
    expect(new URL(daemon.url).hostname).toBe("127.0.0.1");
    const health = await fetch(`${daemon.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const surface = await runtime.publishSurface({ format: "other", version: "1", payload: null });
    const before = await runtime.inspect();
    const snapshot = await fetch(`${daemon.url}/snapshot`);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual(before);

    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: "constructor", tool: "missing" }),
      404,
      /unknown surface/,
    );
    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "missing" }),
      400,
      /unknown tool/,
    );
    await expectHttpError(
      post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "x", args: [] }),
      400,
      /args object/,
    );
    await expectHttpError(post(daemon.url, "/run", { prompt: "  " }), 400, /nonempty prompt/);
    await expectHttpError(
      fetch(`${daemon.url}/run`, { method: "POST", body: "{" }),
      400,
      /valid JSON/,
    );
    await expectHttpError(
      post(daemon.url, "/approvals/constructor/approve"),
      404,
      /unknown approval/,
    );
    expect(await runtime.inspect()).toEqual(before);
  });

  it("uses the stored surface principal and reports a missing executor on approval", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    const runDemo = () =>
      post(daemon.url, "/run", {
        prompt: "Inspect this workspace",
        requestId: "demo",
      });
    const run = await runDemo();
    expect(run.status).toBe(200);
    const result: unknown = await run.json();
    expect(result).toMatchObject({
      status: "done",
      answer: expect.stringContaining("Demo complete"),
    });
    const duplicate = await runDemo();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual(result);
    const surface = Object.values((await runtime.inspect()).ledger.surfaces)[0];
    const query = await post(daemon.url, "/invoke", {
      surfaceId: surface.id,
      tool: "list_assignments",
    });
    expect(query.status).toBe(200);
    expect(await query.json()).toMatchObject({
      status: "completed",
      value: [expect.objectContaining({ status: "completed" })],
    });

    const mutation = await post(daemon.url, "/invoke", {
      surfaceId: surface.id,
      tool: "delegate_worker",
      args: { objective: "Do more work" },
      principal: { kind: "system", id: "spoofed" },
      capability: "txtbx.ledger.read",
    });
    expect(mutation.status).toBe(200);
    const pending = Object.values((await runtime.inspect()).ledger.approvals)[0];
    expect(await mutation.json()).toMatchObject({
      status: "approval_required",
      approvalId: pending.id,
    });
    expect(pending.invocation).toMatchObject({
      principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
      capability: "txtbx.worker.delegate",
      surfaceBindingName: "delegate_worker",
      arguments: { objective: "Do more work" },
    });
    const approval = await post(daemon.url, `/approvals/${pending.id}/approve`);
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({
      status: "approved",
      result: { status: "not_implemented" },
    });
    expect(Object.keys((await runtime.inspect()).ledger.assignments)).toHaveLength(1);
  });

  it("streams a snapshot and mutation completions, executes on approval, and rejects without execution", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished, {
      ...DEFAULT_CAPABILITY_POLICY,
      surfaceMutationCapabilities: ["txtbx.assignments.list"],
    });
    const surface = await runtime.publishSurface({
      format: "other",
      version: "1",
      payload: null,
      capabilities: [
        {
          name: "list",
          capability: "txtbx.assignments.list",
          effect: "mutation",
          approval: "required",
        },
      ],
    });
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const events = await fetch(`${daemon.url}/events`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    expect(events.status).toBe(200);
    expect(events.headers.get("content-type")).toBe("text/event-stream");
    const nextEvent = eventReader(events);
    expect(await nextEvent()).toEqual({ event: "snapshot", data: await runtime.inspect() });

    const run = await post(daemon.url, "/run", { prompt: "Inspect this workspace" });
    expect(await nextEvent()).toEqual({ event: "run", data: await run.json() });

    const invoke = () => post(daemon.url, "/invoke", { surfaceId: surface.id, tool: "list" });
    const first = await invoke();
    const [pending] = Object.values((await runtime.inspect()).ledger.approvals);
    expect(await nextEvent()).toEqual({ event: "invoke", data: await first.json() });
    const [approved, duplicate] = await Promise.all([
      post(daemon.url, `/approvals/${pending.id}/approve`),
      post(daemon.url, `/approvals/${pending.id}/approve`),
    ]).then((responses) => responses.sort((left, right) => left.status - right.status));
    expect(approved.status).toBe(200);
    expect(duplicate.status).toBe(409);
    const approvedRecord: unknown = await approved.json();
    expect(approvedRecord).toMatchObject({
      status: "approved",
      decidedAt: expect.any(String),
      result: {
        status: "completed",
        invocationId: pending.invocation.id,
        value: [expect.objectContaining({ status: "completed" })],
      },
    });
    expect(await nextEvent()).toEqual({ event: "approve", data: approvedRecord });
    expect(await nextEvent()).toEqual({ event: "approve", data: await duplicate.json() });

    const second = await invoke();
    const rejectedId = Object.values((await runtime.inspect()).ledger.approvals).find(
      (record) => record.status === "pending",
    )?.id;
    expect(rejectedId).toBeDefined();
    expect(await nextEvent()).toEqual({ event: "invoke", data: await second.json() });
    const rejected = await post(daemon.url, `/approvals/${rejectedId}/reject`);
    expect(rejected.status).toBe(200);
    const rejectedRecord: unknown = await rejected.json();
    expect(rejectedRecord).toMatchObject({ status: "rejected", decidedAt: expect.any(String) });
    expect(rejectedRecord).not.toHaveProperty("result");
    expect(await nextEvent()).toEqual({ event: "reject", data: rejectedRecord });
    await expectHttpError(
      post(daemon.url, `/approvals/${rejectedId}/approve`),
      409,
      /already resolved/,
    );
    const snapshot = await fetch(`${daemon.url}/snapshot`);
    expect(await snapshot.json()).toMatchObject({
      ledger: { approvals: { [pending.id]: approvedRecord, [rejectedId ?? ""]: rejectedRecord } },
    });
    controller.abort();
  });

  it("routes CLI run, inspect, and invoke remotely without creating a local database", async ({
    onTestFinished,
  }) => {
    const { daemon, runtime } = await openDaemon(onTestFinished);
    const directory = await mkdtemp(join(tmpdir(), "txtbx-client-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "must-not-exist", "state.sqlite");
    const cli = (args: Array<string>, envUrl: string) =>
      runCli(process.execPath, [cliPath, ...args, "--db", database, "--json"], {
        env: { ...process.env, TXTBX_DAEMON_URL: envUrl },
      });
    const run = await cli(
      ["run", "--daemon-url", daemon.url, "Inspect this workspace"],
      "http://127.0.0.1:1",
    );
    expect(JSON.parse(run.stdout)).toMatchObject({ status: "done" });
    const inspection = await cli(["inspect"], daemon.url);
    expect(JSON.parse(inspection.stdout)).toEqual(await runtime.inspect());
    const surface = Object.values((await runtime.inspect()).ledger.surfaces)[0];
    const invoke = await cli(
      ["invoke", "--surface", surface.id, "--tool", "list_assignments"],
      daemon.url,
    );
    expect(JSON.parse(invoke.stdout)).toMatchObject({ status: "completed" });
    await expect(access(join(directory, "must-not-exist"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

async function openDaemon(
  onFinish: (cleanup: () => Promise<void>) => void,
  policy: CapabilityPolicy = DEFAULT_CAPABILITY_POLICY,
) {
  const runtime: TxtbxRuntime = await openTxtbxRuntime({
    storage: createMemoryStorage(),
    models: createScriptedDemoModels(),
    cwd: process.cwd(),
    coordinatorModel: DEMO_MODEL,
    policy,
    resume: "on_run",
  });
  const daemon = await startDaemon(runtime, { port: 0 }).catch(async (error: unknown) => {
    await runtime.close();
    throw error;
  });
  onFinish(async () => {
    try {
      await daemon.close();
    } finally {
      await runtime.close();
    }
  });
  return { daemon, runtime };
}

function post(url: string, path: string, body?: object): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function expectHttpError(
  request: Promise<Response>,
  status: number,
  error: RegExp,
): Promise<void> {
  const response = await request;
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: expect.stringMatching(error) });
}

function eventReader(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("expected an event stream body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error("event stream ended before the next event");
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const [eventLine, dataLine] = frame.split("\n");
    const data: unknown = JSON.parse(dataLine.slice("data: ".length));
    return { event: eventLine.slice("event: ".length), data };
  };
}
