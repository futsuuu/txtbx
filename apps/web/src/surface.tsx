import { CapabilityResultSchema, InvokeRequestSchema, safeParseWire } from "@txtbx/protocol";
import type { ApprovalRecord, SurfaceArtifact, SurfaceEffect } from "@txtbx/protocol";
import {
  getOpenUiProgram,
  OPENUI_SURFACE_FORMAT,
  OPENUI_SURFACE_VERSION,
} from "@txtbx/surface-openui";
import { Renderer } from "openui-solid";
import type { ToolProviderInput } from "openui-solid";
import { createMemo, createSignal, Errored, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";
import { SurfaceAction, surfaceLibrary } from "./surface-library.tsx";

export function Surface(props: {
  projectPath: string;
  artifact: SurfaceArtifact;
  approvals: ReadonlyMap<string, ApprovalRecord>;
}) {
  const artifact = props.artifact;
  const program = getOpenUiProgram(artifact);
  const unsupported =
    artifact.format === OPENUI_SURFACE_FORMAT && artifact.version !== OPENUI_SURFACE_VERSION;
  const [invalid, setInvalid] = createSignal(false);
  const [acting, setActing] = createSignal(false);
  const [approvalId, setApprovalId] = createSignal<string>();
  const [error, setError] = createSignal("");
  // Synchronous reentry guard as well as the reactive disabled state.
  let inFlight = false;
  const approval = createMemo(() => {
    const id = approvalId();
    return id === undefined ? undefined : props.approvals.get(id);
  });
  const pending = createMemo(() => {
    const tracked = approvalId() !== undefined && (approval()?.status ?? "pending") === "pending";
    return (
      tracked ||
      [...props.approvals.values()].some(
        (record) => record.status === "pending" && record.invocation.surfaceId === artifact.id,
      )
    );
  });
  const failure = createMemo(() => {
    const record = approval();
    if (record?.status === "rejected" || record?.status === "expired") {
      return `Approval ${record.status}`;
    }
    const result = record?.result;
    return error() || (result && result.status !== "completed" ? result.message : "");
  });

  async function invoke(effect: SurfaceEffect, name: unknown, args: unknown) {
    if (
      !artifact.capabilities.some((binding) => binding.name === name && binding.effect === effect)
    ) {
      throw new Error(effect === "query" ? "Unknown surface query" : "Unknown surface mutation");
    }
    const request = safeParseWire(InvokeRequestSchema, {
      surfaceId: artifact.id,
      tool: name,
      args,
      effect,
      ...(effect === "query" ? { passive: true } : {}),
    });
    if (!request.success) {
      throw new Error("Invalid surface tool arguments");
    }
    return post(`${props.projectPath}/invoke`, CapabilityResultSchema, request.data);
  }

  // OpenUI's provider does not distinguish queries from mutations. Only the
  // Button click handler can use the separate mutation dispatch path.
  const tools: ToolProviderInput = {
    async callTool({ name, arguments: args }: { name: string; arguments?: unknown }) {
      const result = await invoke("query", name, args);
      if (result.status !== "completed") {
        throw new Error(result.message);
      }
      return { content: [], structuredContent: result.value };
    },
  };
  const actions = {
    disabled: () => acting() || pending(),
    async run(
      action: (mutate: (name: unknown, args: unknown) => Promise<boolean>) => Promise<void>,
    ) {
      if (inFlight || pending()) {
        return;
      }
      inFlight = true;
      setActing(true);
      setApprovalId(undefined);
      setError("");
      try {
        await action(async (name, args) => {
          const result = await invoke("mutation", name, args);
          if (result.status === "completed") {
            return true;
          }
          if (result.status === "approval_required" && result.approvalId) {
            setApprovalId(result.approvalId);
            return false;
          }
          throw new Error(result.message);
        });
      } catch (error_) {
        setError(errorMessage(error_));
      } finally {
        inFlight = false;
        setActing(false);
      }
    },
  };

  return (
    <section class="surface" aria-label={artifact.title ?? "Surface"}>
      <Show when={artifact.title}>
        <strong>{artifact.title}</strong>
      </Show>
      <Show
        when={program}
        fallback={<div>{unsupported ? "Unsupported OpenUI version" : "Surface unavailable"}</div>}
      >
        <Errored fallback={<div>Surface unavailable</div>}>
          <SurfaceAction value={actions}>
            <Renderer
              response={program}
              library={surfaceLibrary}
              toolProvider={tools}
              onError={(errors) => {
                setInvalid(
                  errors.some(
                    ({ source, severity }) =>
                      (source === "parser" || source === "runtime") && severity !== "warning",
                  ),
                );
                if (errors.length > 0) {
                  console.error("[txtbx] Surface diagnostics", errors);
                }
              }}
            />
          </SurfaceAction>
          <Show when={pending()}>
            <div role="status">Awaiting approval</div>
          </Show>
          <Show when={failure()}>{(message) => <div role="alert">{message()}</div>}</Show>
          <Show when={invalid()}>
            <div>Surface could not be fully rendered</div>
          </Show>
        </Errored>
      </Show>
    </section>
  );
}
