import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@txtbx/protocol";
import { OPENUI_SURFACE_FORMAT, OPENUI_SURFACE_VERSION } from "@txtbx/surface-openui";
import { DELEGATE_WORKER_TOOL, PUBLISH_SURFACE_TOOL } from "./extensions.ts";

export const DEMO_MODEL: ModelRef = { provider: "faux", modelId: "txtbx-demo" };

/**
 * Deterministic model script for smoke tests and the CLI --fake mode.
 * It exercises coordinator -> worker -> surface publication -> synthesis
 * without credentials or network access.
 */
export function createScriptedDemoModels({
  tokensPerSecond,
}: { tokensPerSecond?: number } = {}): Models {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    ...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
    models: [{ id: DEMO_MODEL.modelId, name: "txtbx demo", reasoning: true }],
  });
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall(DELEGATE_WORKER_TOOL, {
        objective: "Inspect the workspace root and report what kind of project this appears to be.",
        context: "This is a deterministic txtbx smoke run. Use read-only evidence.",
        acceptanceCriteria: ["Name the evidence you inspected", "Return the required JSON report"],
        capabilities: ["read", "bash"],
        maxTurns: 8,
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(
      JSON.stringify({
        status: "completed",
        summary: "The workspace is a Vite+ pnpm monorepo for the txtbx headless harness prototype.",
        evidence: [
          {
            kind: "observation",
            summary: "The scripted worker attempted to read README.md in its isolated assignment.",
            reference: "txtbx demo",
          },
        ],
        artifacts: [],
        uncertainties: ["This report is scripted and does not prove a real model inspected files."],
      }),
    ),
    fauxAssistantMessage(
      fauxToolCall(PUBLISH_SURFACE_TOOL, {
        format: OPENUI_SURFACE_FORMAT,
        version: OPENUI_SURFACE_VERSION,
        title: "txtbx assignments",
        payload: {
          program:
            'root = Stack(@Each(assignments, "row", Text(row.report.summary)))\nassignments = Query("list_assignments", {})',
        },
        capabilities: [
          {
            name: "list_assignments",
            capability: "txtbx.assignments.list",
            effect: "query",
            approval: "never",
          },
          {
            name: "delegate_worker",
            capability: "txtbx.worker.delegate",
            effect: "mutation",
            approval: "required",
          },
        ],
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      "Demo complete: the coordinator delegated one isolated worker assignment, received its structured report, and published an OpenUI surface artifact without giving the surface ambient authority.",
    ),
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
