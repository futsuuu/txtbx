import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DEFAULT_CAPABILITY_POLICY } from "@txtbx/core";
import {
  createScriptedDemoModels,
  DEMO_MODEL,
  openNodeSqliteStorage,
  openTxtbxRuntime,
} from "../src/index.ts";

describe("txtbx Pi Durable runtime", () => {
  it("delegates to a worker, publishes a surface, and persists the ledger", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-runtime-"));
    const databasePath = join(directory, "state.sqlite");
    try {
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(databasePath),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
      });
      const result = await runtime.run("Inspect this workspace", { requestId: "demo-run" });
      expect(result.status).toBe("done");
      expect(result.answer).toContain("Demo complete");

      const assignments = Object.values(result.ledger.assignments);
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.status).toBe("completed");
      expect(assignments[0]?.assignment.capabilities).toEqual(["read", "bash"]);

      const surfaces = Object.values(result.ledger.surfaces);
      expect(surfaces).toHaveLength(1);
      expect(surfaces[0]?.format).toBe("openui");

      const surface = surfaces[0];
      const query = await runtime.invokeSurfaceCapability({
        id: "query-1",
        principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
        capability: "txtbx.assignments.list",
        arguments: {},
        surfaceId: surface.id,
        requestedAt: new Date().toISOString(),
      });
      expect(query.status).toBe("completed");

      const mutation = await runtime.invokeSurfaceCapability({
        id: "mutation-1",
        principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
        capability: "txtbx.worker.delegate",
        arguments: { objective: "Do more work" },
        surfaceId: surface.id,
        requestedAt: new Date().toISOString(),
      });
      expect(mutation.status).toBe("approval_required");
      await runtime.close();

      const reopened = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(databasePath),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
      });
      const inspection = await reopened.inspect();
      expect(Object.keys(inspection.ledger.assignments)).toHaveLength(1);
      expect(Object.keys(inspection.ledger.surfaces)).toHaveLength(1);
      expect(Object.values(inspection.ledger.approvals)[0]?.status).toBe("pending");
      await reopened.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("confines worker file tools to the txtbx root, including through symlinks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-confine-"));
    const root = join(directory, "root");
    const outside = join(directory, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "top-secret-value");
    await symlink(outside, join(root, "link"));
    try {
      const faux = fauxProvider({
        provider: DEMO_MODEL.provider,
        models: [{ id: DEMO_MODEL.modelId, name: "txtbx demo", reasoning: true }],
      });
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("delegate_worker", {
            objective: "Try to read outside the root.",
            capabilities: ["read"],
            maxTurns: 8,
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("read", { path: join(outside, "secret.txt") }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxToolCall("read", { path: "link/secret.txt" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(
          JSON.stringify({
            status: "blocked",
            summary: "Both reads were blocked by path confinement.",
            evidence: [],
            artifacts: [],
            uncertainties: [],
          }),
        ),
        fauxAssistantMessage("Worker could not read outside the root."),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models,
        cwd: root,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
        policy: {
          ...DEFAULT_CAPABILITY_POLICY,
          allowedWorkerCapabilities: ["read"],
          defaultWorkerCapabilities: ["read"],
        },
      });
      const result = await runtime.run("Read the secret", { requestId: "confine-run" });
      expect(result.status).toBe("done");
      expect(JSON.stringify(result)).not.toContain("top-secret-value");
      const assignments = Object.values(result.ledger.assignments);
      expect(assignments[0]?.report?.status).toBe("blocked");
      await runtime.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("authorizes the exact surface binding requested", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-binding-"));
    try {
      const runtime = await openTxtbxRuntime({
        storage: await openNodeSqliteStorage(join(directory, "state.sqlite")),
        models: createScriptedDemoModels(),
        cwd: directory,
        coordinatorModel: DEMO_MODEL,
        workerModel: DEMO_MODEL,
        resume: false,
      });
      const surface = await runtime.publishSurface({
        format: "openui",
        version: "prototype-1",
        payload: { program: "root = Stack([])" },
        capabilities: [
          {
            name: "list_assignments",
            capability: "txtbx.assignments.list",
            effect: "query",
            approval: "never",
          },
          {
            name: "list_assignments_gated",
            capability: "txtbx.assignments.list",
            effect: "mutation",
            approval: "required",
          },
        ],
      });
      const invoke = (bindingName: string) =>
        runtime.invokeSurfaceCapability({
          id: `invoke-${bindingName}`,
          principal: { kind: "surface", id: `openui:${surface.id}`, surfaceId: surface.id },
          capability: "txtbx.assignments.list",
          arguments: {},
          surfaceId: surface.id,
          surfaceBindingName: bindingName,
          requestedAt: new Date().toISOString(),
        });
      expect((await invoke("list_assignments")).status).toBe("completed");
      // Same capability, gated binding: must not fall back to the query binding.
      expect((await invoke("list_assignments_gated")).status).toBe("denied");
      await runtime.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
