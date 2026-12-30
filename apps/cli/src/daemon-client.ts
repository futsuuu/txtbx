import type {
  CapabilityResult,
  InvokeRequest,
  JsonObject,
  RunRequest,
  TaskRecord,
  TxtbxAbortResult,
  TxtbxInspection,
  TxtbxRunResult,
} from "@txtbx/protocol";

export interface TxtbxClient {
  run(prompt: string, options?: { requestId?: string }): Promise<TxtbxRunResult>;
  abort(): Promise<TxtbxAbortResult>;
  inspect(): Promise<TxtbxInspection>;
  listTasks(): Promise<Array<TaskRecord>>;
  invoke(surfaceId: string, tool: string, args: JsonObject): Promise<CapabilityResult>;
}

export function createDaemonClient(value: string): TxtbxClient {
  const base = new URL(value);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("daemon URL must use http or https");
  }
  if (!base.pathname.endsWith("/")) {
    base.pathname += "/";
  }
  return {
    run: (prompt, options) =>
      request("run", { prompt, requestId: options?.requestId } satisfies RunRequest),
    abort: () => request("abort", {}),
    inspect: () => request("snapshot"),
    listTasks: () => request("tasks"),
    invoke: (surfaceId, tool, args) =>
      request("invoke", { surfaceId, tool, args } satisfies InvokeRequest),
  };

  async function request<Result>(path: string, body?: object): Promise<Result> {
    const response = await fetch(
      new URL(path, base),
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    if (!response.ok) {
      const error: unknown = await response.json().catch(() => undefined);
      const message =
        typeof error === "object" &&
        error !== null &&
        "error" in error &&
        typeof error.error === "string"
          ? `: ${error.error}`
          : "";
      throw new Error(`daemon request failed (${response.status})${message}`);
    }
    // The client and daemon share the same response contracts.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (await response.json()) as Result;
  }
}
