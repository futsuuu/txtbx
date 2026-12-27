import { describe, expect, it } from "vite-plus/test";
import { decideCapability, normalizeWorkerAssignment, parseWorkerReport } from "../src/index.ts";

describe("worker assignments", () => {
  it("normalizes a bounded assignment", () => {
    const assignment = normalizeWorkerAssignment(
      {
        objective: "  Inspect the package  ",
        acceptanceCriteria: [" Report evidence "],
        capabilities: ["read", "read"],
      },
      {
        id: "assignment-1",
        cwd: "/tmp/project",
        model: { provider: "openai", modelId: "gpt-6.2-sol" },
        now: new Date("2026-12-26T00:00:00.000Z"),
      },
    );
    expect(assignment.objective).toBe("Inspect the package");
    expect(assignment.capabilities).toEqual(["read"]);
    expect(assignment.acceptanceCriteria).toEqual(["Report evidence"]);
  });

  it("rejects capabilities outside host policy", () => {
    expect(() =>
      normalizeWorkerAssignment(
        { objective: "Edit", capabilities: ["write"] },
        {
          id: "assignment-2",
          cwd: "/tmp/project",
          model: { provider: "faux", modelId: "demo" },
          policy: {
            allowedWorkerCapabilities: ["read"],
            defaultWorkerCapabilities: ["read"],
            surfaceQueryCapabilities: [],
            surfaceMutationCapabilities: [],
            requireApprovalForSurfaceMutations: true,
          },
        },
      ),
    ).toThrow("not allowed by host policy");
  });
});

describe("worker reports", () => {
  it("parses fenced JSON", () => {
    const report = parseWorkerReport(
      '```json\n{"status":"completed","summary":"Done","evidence":[],"artifacts":[],"uncertainties":[]}\n```',
    );
    expect(report.status).toBe("completed");
    expect(report.summary).toBe("Done");
  });

  it("turns an incomplete completed report into blocked", () => {
    const report = parseWorkerReport(
      JSON.stringify({ status: "completed", summary: "Done", evidence: "none" }),
    );
    expect(report.status).toBe("blocked");
  });

  it("turns prose into a blocked report instead of trusting it", () => {
    const report = parseWorkerReport("I think it worked");
    expect(report.status).toBe("blocked");
    expect(report.uncertainties[0]).toContain("JSON report");
  });
});

describe("capability policy", () => {
  it("does not let the coordinator execute tools directly", () => {
    const decision = decideCapability({
      id: "invocation-1",
      principal: { kind: "coordinator", id: "root" },
      capability: "bash",
      arguments: {},
      requestedAt: "2026-12-26T00:00:00.000Z",
    });
    expect(decision.kind).toBe("deny");
  });

  it("requires approval for surface mutations", () => {
    const decision = decideCapability(
      {
        id: "invocation-2",
        principal: { kind: "surface", id: "openui:s1", surfaceId: "s1" },
        capability: "txtbx.worker.delegate",
        arguments: {},
        surfaceId: "s1",
        requestedAt: "2026-12-26T00:00:00.000Z",
      },
      {
        surfaceBinding: {
          name: "delegate",
          capability: "txtbx.worker.delegate",
          effect: "mutation",
          approval: "never",
        },
      },
    );
    expect(decision.kind).toBe("approval_required");
  });
});
