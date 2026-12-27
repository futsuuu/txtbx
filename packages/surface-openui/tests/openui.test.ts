import { describe, expect, it } from "vite-plus/test";
import {
  capabilityResultToOpenUiToolResult,
  getOpenUiProgram,
  OPENUI_PROGRAM_GUIDE,
  openUiEnvelopeToArtifact,
  openUiRequestToInvocation,
} from "../src/index.ts";

describe("OpenUI surface adapter", () => {
  it("stores the program as an opaque artifact and maps tools to capabilities", () => {
    const artifact = openUiEnvelopeToArtifact(
      {
        version: "prototype-1",
        program: 'root = Text("hello")',
        tools: [
          {
            name: "list_assignments",
            capability: "txtbx.assignments.list",
            effect: "query",
            approval: "never",
          },
        ],
      },
      {
        id: "surface-1",
        principal: { kind: "coordinator", id: "root" },
        now: new Date("2026-12-26T00:00:00.000Z"),
      },
    );
    expect(artifact.format).toBe("openui");
    expect(artifact.payload).toEqual({ program: 'root = Text("hello")' });

    const invocation = openUiRequestToInvocation(artifact, {
      invocationId: "invocation-1",
      toolName: "list_assignments",
      arguments: {},
      requestedAt: "2026-12-26T00:00:00.000Z",
    });
    expect(invocation.capability).toBe("txtbx.assignments.list");
    expect(invocation.principal.kind).toBe("surface");
  });

  it("only reads programs at the supported version and recommends Stack for grouping", () => {
    const artifact = openUiEnvelopeToArtifact(
      { version: "prototype-1", program: 'root = Stack([Text("hello")])' },
      { id: "surface", principal: { kind: "system", id: "test" } },
    );
    expect(getOpenUiProgram(artifact)).toBe('root = Stack([Text("hello")])');
    expect(getOpenUiProgram({ ...artifact, version: "future" })).toBeUndefined();
    expect(OPENUI_PROGRAM_GUIDE).toContain("including other groups");
  });

  it("rejects unbound OpenUI tools", () => {
    const artifact = openUiEnvelopeToArtifact(
      { version: "1", program: 'root = Text("x")' },
      { id: "surface-2", principal: { kind: "system", id: "test" } },
    );
    expect(() =>
      openUiRequestToInvocation(artifact, {
        invocationId: "invocation-2",
        toolName: "missing",
        arguments: {},
      }),
    ).toThrow("no capability binding");
  });

  it("maps capability results back to tool results", () => {
    expect(
      capabilityResultToOpenUiToolResult({
        status: "completed",
        invocationId: "invocation-3",
        value: { ok: true },
      }),
    ).toEqual({ ok: true, data: { ok: true } });
  });
});
