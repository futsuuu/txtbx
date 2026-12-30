import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { EMPTY_LEDGER } from "@txtbx/protocol";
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

export default async function setup() {
  const connections: Array<{ since: string | null; lastId: string | null }> = [];
  const aborts: Array<{ method?: string; origin?: string; host?: string }> = [];
  const crossOrigin: Array<{ path: string; origin: string }> = [];
  let stream: ServerResponse | undefined;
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
        if (request.method === "DELETE") {
          connections.length = 0;
          aborts.length = 0;
          crossOrigin.length = 0;
        }
        response.writeHead(204).end();
      }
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
