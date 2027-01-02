import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { EMPTY_LEDGER, RunRequestSchema, safeParseWire } from "@txtbx/protocol";
import { mainInspection } from "./main-chat.ts";
import { firstProject, projectPath } from "./projects.ts";

const cursor = (seq: number) => ({ logId: "orchestrator", seq });
const id = (seq: number) => `${cursor(seq).logId}:${seq}`;
const message = (seq: number, text: string) => ({
  cursor: cursor(seq),
  item: { type: "orchestrator.message", itemId: id(seq), text },
});
const snapshot = (seq: number, text: string, reset = false) => ({
  cursor: cursor(seq),
  reset,
  partial: null,
  ledger: EMPTY_LEDGER,
  timeline: { events: [message(seq, text)], hasMore: false, nextBefore: null },
});

function frame(response: ServerResponse, event: string, data: unknown, seq?: number) {
  response.write(
    `${seq === undefined ? "" : `id: ${id(seq)}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

function json(response: ServerResponse, data: unknown) {
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

export default async function setup() {
  const connections: Array<{ since: string | null; lastId: string | null }> = [];
  const aborts: Array<{ method?: string; origin?: string; host?: string }> = [];
  const crossOrigin: Array<{ path: string; origin: string }> = [];
  let stream: ServerResponse | undefined;
  let mainStream: ServerResponse | undefined;
  let mainRun: ServerResponse | undefined;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const { origin, host } = request.headers;
    if (url.pathname === "/projects") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify([firstProject]));
      return;
    }
    if (
      origin &&
      origin !== `http://${host}` &&
      [`${projectPath}/snapshot`, `${projectPath}/events`].includes(url.pathname)
    ) {
      crossOrigin.push({ path: url.pathname, origin });
      response.end();
      return;
    }
    if (url.pathname === "/__smoke") {
      if (request.method === "GET") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ connections, aborts, crossOrigin }));
      } else {
        stream?.destroy();
        stream = undefined;
        mainStream?.destroy();
        mainStream = undefined;
        mainRun?.destroy();
        mainRun = undefined;
        if (request.method === "DELETE") {
          connections.length = 0;
          aborts.length = 0;
          crossOrigin.length = 0;
        }
        response.writeHead(204).end();
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/main/snapshot") {
      json(response, mainInspection);
      return;
    }
    if (request.method === "GET" && url.pathname === "/main/events") {
      mainStream = response;
      response
        .writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
        .flushHeaders();
      frame(response, "snapshot", snapshot(1, "Main chat history"), 1);
      frame(response, "run.state", { active: false, queued: 0 });
      frame(response, "ready", cursor(1));
      return;
    }
    if (request.method === "POST" && url.pathname === "/main/run" && mainStream) {
      const stream = mainStream;
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        const parsed = safeParseWire(RunRequestSchema, JSON.parse(body));
        if (!parsed.success || parsed.data.requestId === undefined) {
          response.writeHead(400).end();
          return;
        }
        mainRun = response;
        frame(
          stream,
          "timeline",
          {
            cursor: cursor(2),
            item: { itemId: "prompt", type: "user.prompt", text: parsed.data.prompt },
          },
          2,
        );
        frame(stream, "run.state", { active: true, queued: 0 });
        frame(stream, "text.delta", { itemId: "answer", offset: 0, delta: "**Main streaming**" });
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/main/abort" && mainStream && mainRun) {
      frame(mainStream, "text.clear", { itemId: "answer" });
      frame(
        mainStream,
        "timeline",
        {
          cursor: cursor(3),
          item: { itemId: "aborted", type: "run.aborted" },
        },
        3,
      );
      frame(mainStream, "run.state", { active: false, queued: 0 });
      json(mainRun, {
        status: "unanswered",
        reason: "aborted",
        answer: "",
        ledger: EMPTY_LEDGER,
        surfaces: {},
      });
      mainRun = undefined;
      json(response, { status: "aborted" });
      return;
    }
    if (url.pathname === `${projectPath}/abort` && stream) {
      aborts.push({
        method: request.method,
        origin: request.headers.origin,
        host: request.headers.host,
      });
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ status: "aborted" }));
      frame(stream, "run.state", { active: false, queued: 0 });
      frame(stream, "timeline", { ...message(3, "Bad row"), item: null }, 3);
      frame(stream, "timeline", message(4, "Skipped row"), 4);
      return;
    }
    if (url.pathname !== `${projectPath}/events`) {
      response.writeHead(404).end();
      return;
    }
    connections.push({
      since: url.searchParams.get("since"),
      lastId: request.headers["last-event-id"]?.toString() ?? null,
    });
    stream = response;
    response
      .writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
      .flushHeaders();
    switch (connections.length) {
      case 1:
        frame(response, "snapshot", { cursor: null }, 2);
        return;
      case 2:
        frame(response, "snapshot", snapshot(2, "Initial snapshot"), 2);
        break;
      case 3:
        frame(response, "timeline", message(3, "Replayed row"), 3);
        break;
      case 4:
        frame(response, "snapshot", snapshot(4, "Reset snapshot", true), 4);
        break;
      default:
        response.end();
        return;
    }
    frame(response, "run.state", { active: connections.length === 2, queued: 0 });
    frame(response, "ready", cursor(connections.length));
  });

  await once(server.listen(7337, "127.0.0.1"), "listening");
  return () => {
    const closed = once(server.close(), "close");
    server.closeAllConnections();
    return closed;
  };
}
