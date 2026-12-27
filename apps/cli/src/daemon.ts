import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isJsonValue } from "@txtbx/core";
import type { JsonObject } from "@txtbx/protocol";
import { SurfaceToolLookupError } from "@txtbx/runtime-pi";
import type { ApprovalAction, TxtbxRuntime } from "@txtbx/runtime-pi";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 7337;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BUFFERED_EVENT_BYTES = 1024 * 1024;

type Mutation = { event: "run" | "invoke" } | { event: ApprovalAction; encodedApprovalId: string };

export async function startDaemon(
  runtime: TxtbxRuntime,
  { host = DEFAULT_DAEMON_HOST, port = DEFAULT_DAEMON_PORT } = {},
): Promise<{ url: string; loopback: boolean; close(): Promise<void> }> {
  const streams = new Map<ServerResponse, (frame: string) => void>();
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("daemon did not bind a TCP address");
  }
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    url: `http://${urlHost}:${address.port}`,
    loopback: address.address === "::1" || /^(?:::ffff:)?127\./.test(address.address),
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        for (const stream of streams.keys()) {
          stream.end();
        }
      });
    },
  };

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?", 1)[0];
    const mutation = request.method === "POST" ? matchMutation(path) : undefined;
    let status = 200;
    let json: string;
    try {
      let body: unknown;
      if (mutation !== undefined) {
        body = await handleMutation(runtime, request, mutation);
      } else if (request.method === "GET" && path === "/health") {
        body = { ok: true };
      } else if (request.method === "GET" && path === "/snapshot") {
        body = await runtime.inspect();
      } else if (request.method === "GET" && path === "/events") {
        await openEventStream(response);
        return;
      } else {
        throw new HttpError(404, "unknown endpoint");
      }
      json = JSON.stringify(body);
    } catch (error) {
      let message: string;
      if (error instanceof HttpError) {
        status = error.status;
        message = error.message;
      } else if (error instanceof SurfaceToolLookupError) {
        status = error.target === "surface" ? 404 : 400;
        message = error.message;
      } else {
        console.error("[txtbx daemon]", error);
        status = 500;
        message = "internal daemon error";
      }
      json = JSON.stringify({ error: message });
    }

    if (!response.destroyed) {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(json);
    }
    if (mutation !== undefined) {
      const frame = eventFrame(mutation.event, json);
      for (const send of streams.values()) {
        send(frame);
      }
    }
  }

  async function openEventStream(response: ServerResponse): Promise<void> {
    // Buffer mutation events during inspection so the snapshot is always first.
    let pending: Array<string> | undefined = [];
    const remove = () => streams.delete(response);
    streams.set(response, (frame) => {
      if (pending !== undefined) {
        pending.push(frame);
      } else {
        writeEvent(response, frame);
      }
    });
    response.once("close", remove);
    try {
      const snapshot = await runtime.inspect();
      if (response.destroyed || response.writableEnded) {
        return;
      }
      const initial = eventFrame("snapshot", JSON.stringify(snapshot));
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      writeEvent(response, initial);
      for (const frame of pending) {
        writeEvent(response, frame);
      }
      pending = undefined;
    } catch (error) {
      remove();
      throw error;
    }
  }
}

function matchMutation(path: string | undefined): Mutation | undefined {
  if (path === "/run" || path === "/invoke") {
    return { event: path === "/run" ? "run" : "invoke" };
  }
  const [, encodedApprovalId, action] =
    /^\/approvals\/([^/]+)\/(approve|reject)$/.exec(path ?? "") ?? [];
  if (encodedApprovalId !== undefined && (action === "approve" || action === "reject")) {
    return { event: action, encodedApprovalId };
  }
  return undefined;
}

async function handleMutation(runtime: TxtbxRuntime, request: IncomingMessage, mutation: Mutation) {
  switch (mutation.event) {
    case "run": {
      const { prompt, requestId } = await readJsonObject(request);
      if (!isNonemptyString(prompt) || (requestId !== undefined && typeof requestId !== "string")) {
        throw new HttpError(400, "run requires a nonempty prompt and optional string requestId");
      }
      return runtime.run(prompt, requestId === undefined ? {} : { requestId });
    }
    case "invoke": {
      const { surfaceId, tool, args } = await readJsonObject(request);
      if (
        !isNonemptyString(surfaceId) ||
        !isNonemptyString(tool) ||
        (args !== undefined && !isJsonObject(args))
      ) {
        throw new HttpError(400, "invoke requires a surfaceId, tool, and optional args object");
      }
      return runtime.invokeSurfaceTool(surfaceId, tool, args);
    }
    case "approve":
    case "reject": {
      const id = decodeApprovalId(mutation.encodedApprovalId);
      const resolution = await runtime.resolveApproval(id, mutation.event);
      if (resolution.status === "resolved") {
        return resolution.approval;
      }
      if (resolution.status === "not_found") {
        throw new HttpError(404, `unknown approval: ${id}`);
      }
      throw new HttpError(409, `approval already resolved: ${id}`);
    }
  }
}

async function readJsonObject(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "request body is too large");
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new HttpError(400, "request body must be valid JSON");
  }
  if (!isJsonObject(value)) {
    throw new HttpError(400, "request body must be a JSON object");
  }
  return value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && isJsonValue(value);
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function decodeApprovalId(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
    throw new HttpError(400, "invalid approval ID");
  }
}

function eventFrame(event: string, json: string): string {
  return `event: ${event}\ndata: ${json}\n\n`;
}

function writeEvent(response: ServerResponse, frame: string): void {
  if (!response.destroyed && !response.writableEnded) {
    if (response.writableLength > MAX_BUFFERED_EVENT_BYTES) {
      response.destroy();
    } else {
      response.write(frame);
    }
  }
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
