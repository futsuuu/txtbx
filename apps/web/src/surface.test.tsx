import { InvokeRequestSchema } from "@txtbx/protocol";
import type { ApprovalRecord, InvokeRequest, SurfaceArtifact } from "@txtbx/protocol";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { button, enterValue, mount } from "../tests/dom.ts";
import { projectPath } from "../tests/projects.ts";
import { RootItem } from "./root-item.tsx";
import { Surface } from "./surface.tsx";

const day = "2026-12-28T00:00:00.000Z";
const principal = { kind: "system", id: "test" } as const;
const artifact: SurfaceArtifact = {
  id: "surface",
  format: "openui",
  version: "prototype-1",
  createdBy: principal,
  createdAt: day,
  revision: 0,
  capabilities: [
    { name: "read", capability: "fixture.read", effect: "query", approval: "never" },
    { name: "change", capability: "fixture.change", effect: "mutation", approval: "required" },
  ],
  payload: {
    program: [
      '$probe = "read"',
      "data = Query($probe, {})",
      'check = Query("read", {probe: $probe})',
      'change = Mutation("change", {text: $probe})',
      'root = Stack([Text(data.message), Text(check.message), TextField("probe", "Probe", $probe), Button("Request change", Action([@Run(change)]))])',
    ].join("\n"),
  },
};
const pending: ApprovalRecord = {
  id: "approval",
  status: "pending",
  reason: "Required",
  createdAt: day,
  invocation: {
    id: "change",
    principal,
    capability: "fixture.change",
    arguments: {},
    surfaceId: artifact.id,
    requestedAt: day,
  },
};

function mockInvoke(mutate: () => Promise<Response>) {
  const requests: Array<InvokeRequest> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(`/api${projectPath}/invoke`);
      expect(init.method).toBe("POST");
      const request = InvokeRequestSchema.parse(JSON.parse(String(init.body)));
      requests.push(request);
      if (request.effect === "mutation") {
        return mutate();
      }
      return Response.json({
        status: "completed",
        invocationId: "query",
        value: { message: "Query loaded" },
      });
    }),
  );
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("renders Stack recursively, accepts a Text root, and does not render unsupported versions", () => {
  const container = mount(() => (
    <>
      <Surface
        projectPath={projectPath}
        artifact={{
          ...artifact,
          payload: { program: 'root = Stack([Stack([Text("Nested content")])])' },
        }}
        approvals={new Map()}
      />
      <Surface
        projectPath={projectPath}
        artifact={{ ...artifact, payload: { program: 'root = Text("Text root content")' } }}
        approvals={new Map()}
      />
      <Surface
        projectPath={projectPath}
        artifact={{
          ...artifact,
          version: "future",
          payload: { program: 'root = Text("Not rendered")' },
        }}
        approvals={new Map()}
      />
    </>
  ));
  expect(container.querySelector(".stack > .stack")?.textContent).toBe("Nested content");
  expect(container.textContent).toContain("Text root content");
  expect(container.textContent).toContain("Unsupported OpenUI version");
  expect(container.textContent).not.toContain("Not rendered");
});

test("keeps reactive queries passive while a user mutation is in flight or awaiting approval", async () => {
  const reply = Promise.withResolvers<Response>();
  const requests = mockInvoke(() => reply.promise);
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  const [approvals, setApprovals] = createSignal<ReadonlyMap<string, ApprovalRecord>>(new Map());
  const container = mount(() => (
    <Surface projectPath={projectPath} artifact={artifact} approvals={approvals()} />
  ));
  await vi.waitFor(() => expect(container.textContent).toContain("Query loaded"));
  expect(requests).toContainEqual({
    surfaceId: "surface",
    tool: "read",
    args: {},
    effect: "query",
    passive: true,
  });

  const change = button(container, "Request change");
  change.click();
  change.click();
  enterValue(container.querySelector("input")!, "change");
  await vi.waitFor(() => {
    expect(requests).toContainEqual({
      surfaceId: "surface",
      tool: "read",
      args: { probe: "change" },
      effect: "query",
      passive: true,
    });
    expect(diagnostic).toHaveBeenCalledWith(
      "[txtbx] Surface diagnostics",
      expect.arrayContaining([
        expect.objectContaining({
          source: "query",
          toolName: "change",
          message: expect.stringContaining("Unknown surface query"),
        }),
      ]),
    );
  });
  expect(requests.filter(({ effect }) => effect === "mutation")).toEqual([
    { surfaceId: "surface", tool: "change", args: { text: "read" }, effect: "mutation" },
  ]);
  expect(
    requests
      .filter(({ effect }) => effect === "query")
      .every(({ tool, passive }) => tool === "read" && passive),
  ).toBe(true);

  setApprovals(new Map([[pending.id, pending]]));
  reply.resolve(
    Response.json({
      status: "approval_required",
      invocationId: "change",
      approvalId: pending.id,
      message: "Required",
    }),
  );
  await vi.waitFor(() =>
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Awaiting approval"),
  );
  expect(change.disabled).toBe(true);
  change.click();
  expect(requests.filter(({ effect }) => effect === "mutation")).toHaveLength(1);

  setApprovals(new Map([[pending.id, { ...pending, status: "rejected", decidedAt: day }]]));
  await vi.waitFor(() => expect(change.disabled).toBe(false));
  expect(container.textContent).toContain("Approval rejected");
});

test.each([
  {
    response: { status: "denied", invocationId: "change", message: "Action denied" },
    code: 200,
    message: "Action denied",
  },
  {
    response: { error: "Mutation transport failed" },
    code: 502,
    message: "Mutation transport failed",
  },
])(
  "surfaces a mutation failure without leaving actions disabled: $message",
  async ({ response, code, message }) => {
    const requests = mockInvoke(() => Promise.resolve(Response.json(response, { status: code })));
    const container = mount(() => (
      <Surface projectPath={projectPath} artifact={artifact} approvals={new Map()} />
    ));
    button(container, "Request change").click();
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(message),
    );
    expect(requests.filter(({ effect }) => effect === "mutation")).toHaveLength(1);
    expect(button(container, "Request change").disabled).toBe(false);
  },
);

test("disables both approval controls while a rejection is pending", async () => {
  const rejected: ApprovalRecord = { ...pending, status: "rejected", decidedAt: day };
  const reply = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValue(reply.promise);
  vi.stubGlobal("fetch", fetch);
  const container = mount(() => (
    <RootItem
      projectPath={projectPath}
      item={{ type: "approval", itemId: pending.id, record: pending }}
      openWork={() => {}}
      approvals={new Map()}
    />
  ));
  const reject = button(container, "Reject");
  reject.click();
  flush();
  expect(reject.disabled).toBe(true);
  expect(button(container, "Approve").disabled).toBe(true);
  reject.click();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api${projectPath}/approvals/approval/reject`, {
    method: "POST",
  });
  reply.resolve(Response.json(rejected));
  await reply.promise;
});
