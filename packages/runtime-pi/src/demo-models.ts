import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { CredentialStore, FauxResponseFactory, Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@txtbx/protocol";
import { OPENUI_SURFACE_FORMAT, OPENUI_SURFACE_VERSION } from "@txtbx/surface-openui";
import { DELEGATE_WORKER_TOOL, LIST_WORKS_TOOL, PUBLISH_SURFACE_TOOL } from "./extensions.ts";
import { LIST_PROJECTS_TOOL } from "./main-chat.ts";
import { WORK_FINISHED_NOTICE } from "./worker-provider.ts";

export const DEMO_MODEL: ModelRef = { provider: "faux", modelId: "txtbx-demo" };

export function createScriptedDemoModels({
  tokensPerSecond,
  credentials,
}: { tokensPerSecond?: number; credentials?: CredentialStore } = {}): Models {
  const faux = fauxProvider({
    provider: DEMO_MODEL.provider,
    ...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
    models: [{ id: DEMO_MODEL.modelId, name: "txtbx demo", reasoning: true }],
  });
  const respond: FauxResponseFactory = ({ messages }) => {
    // The root and worker can request their next steps in either order.
    faux.appendResponses([respond]);
    const last = messages.at(-1);
    if (last?.role === "toolResult") {
      switch (last.toolName) {
        case LIST_PROJECTS_TOOL:
          return fauxAssistantMessage(
            "Demo project list:\n" +
              last.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n"),
          );
        case "read":
          return fauxAssistantMessage(
            JSON.stringify({
              status: "completed",
              summary:
                "The workspace is a Vite+ pnpm monorepo for the txtbx headless harness prototype.",
              evidence: [
                {
                  kind: "observation",
                  summary:
                    "The scripted worker attempted to read README.md in its isolated conversation.",
                  reference: "txtbx demo",
                },
              ],
              artifacts: [],
              uncertainties: [
                "This report is scripted and does not prove a real model inspected files.",
              ],
            }),
          );
        case DELEGATE_WORKER_TOOL:
          return fauxAssistantMessage("Worker started. I’ll read its report when it finishes.");
        case LIST_WORKS_TOOL:
          return call(PUBLISH_SURFACE_TOOL, {
            format: OPENUI_SURFACE_FORMAT,
            version: OPENUI_SURFACE_VERSION,
            title: "txtbx work records",
            payload: {
              program:
                'root = Stack(@Each(works, "row", Text(row.report.summary)))\nworks = Query("list_works", {})',
            },
            capabilities: [
              {
                name: "list_works",
                capability: "txtbx.works.list",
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
          });
        case PUBLISH_SURFACE_TOOL:
          return fauxAssistantMessage(
            "Demo complete: the orchestrator read the isolated worker’s report using list_works and published an OpenUI surface artifact without giving the surface ambient authority.",
          );
      }
    }
    if (last?.role === "user" && typeof last.content === "string") {
      if (last.content.startsWith(WORK_FINISHED_NOTICE)) {
        return call(LIST_WORKS_TOOL);
      }
      if (last.content.startsWith("New txtbx inbox item:")) {
        return fauxAssistantMessage("Inbox item received.");
      }
      if (last.content.startsWith("You are a txtbx worker.")) {
        return call("read", { path: "README.md" });
      }
    }
    if (
      messages.some(
        (message) =>
          message.role === "system" &&
          message.toolsAdded?.some((tool) => tool.name === LIST_PROJECTS_TOOL),
      )
    ) {
      return call(LIST_PROJECTS_TOOL);
    }
    return call(DELEGATE_WORKER_TOOL, {
      objective: "Inspect the workspace root and report what kind of project this appears to be.",
      context: "This is a deterministic txtbx smoke run. Use read-only evidence.",
      acceptanceCriteria: ["Name the evidence you inspected", "Return the required JSON report"],
      capabilities: ["read", "bash"],
      maxTurns: 8,
    });
  };
  faux.setResponses([respond]);

  const models = createModels(credentials === undefined ? {} : { credentials });
  models.setProvider(faux.provider);
  return models;
}

function call(name: string, args: Parameters<typeof fauxToolCall>[1] = {}) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}
