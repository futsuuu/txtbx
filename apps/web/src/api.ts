import { ErrorResponseSchema, safeParseWire } from "@txtbx/protocol";
import type { JsonObject } from "@txtbx/protocol";
import type { ZodType } from "zod/v4";

export async function readResponse<T>(response: Response, schema: ZodType<T>): Promise<T> {
  const value: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = safeParseWire(ErrorResponseSchema, value);
    throw new Error(parsed.success ? parsed.data.error : `Request failed (${response.status})`);
  }
  const parsed = safeParseWire(schema, value);
  if (!parsed.success) {
    throw new Error("Invalid daemon response");
  }
  return parsed.data;
}

export async function post<T>(
  path: string,
  schema: ZodType<T>,
  body?: JsonObject,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: "POST",
    ...(signal === undefined ? {} : { signal }),
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return readResponse(response, schema);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed";
}
