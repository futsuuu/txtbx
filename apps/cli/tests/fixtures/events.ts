import { types } from "node:util";
import { expect } from "vite-plus/test";

export async function openEvents(
  url: string,
  onFinish: (cleanup: () => void) => void,
  lastId?: string,
  path = "/events",
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  onFinish(abort);
  const response = await fetch(`${url}${path}`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    ...(lastId === undefined ? {} : { headers: { "Last-Event-ID": lastId } }),
  });
  expect(response.status).toBe(200);
  return Object.assign(eventReader(response), { abort });
}

export function eventReader(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("expected an event stream body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  return async function next(
    includeStreamState = false,
  ): Promise<{ event: string; id: string; data: unknown }> {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error("event stream ended before the next event");
      }
      const value: unknown = chunk.value;
      if (!types.isUint8Array(value)) {
        throw new Error("expected bytes from the event stream");
      }
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const [eventLine, ...lines] = frame.split("\n");
    const id = lines.find((line) => line.startsWith("id: "))?.slice("id: ".length) ?? "";
    const data: unknown = JSON.parse(
      lines.find((line) => line.startsWith("data: "))?.slice("data: ".length) ?? "null",
    );
    const event = eventLine.slice("event: ".length);
    return !includeStreamState && (event === "ready" || event === "run.state")
      ? next()
      : { event, id, data };
  };
}
