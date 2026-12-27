import { createSurfaceArtifact, TxtbxValidationError } from "@txtbx/core";
import type {
  CapabilityInvocation,
  CapabilityResult,
  JsonObject,
  Principal,
  SurfaceArtifact,
  SurfaceCapabilityBinding,
} from "@txtbx/protocol";

import { OPENUI_SURFACE_FORMAT } from "./web-program.ts";

export * from "./web-program.ts";

export type OpenUiToolBinding = SurfaceCapabilityBinding;

export type OpenUiProgramEnvelope = {
  readonly version: string;
  readonly title?: string;
  /** OpenUI Lang source. txtbx stores it as an opaque, versioned payload. */
  readonly program: string;
  /**
   * Query/Mutation tool names used by the program, mapped to txtbx
   * capabilities. The renderer never receives ambient host authority; every
   * call is translated to a CapabilityInvocation and authorized by core.
   */
  readonly tools?: Array<OpenUiToolBinding>;
};

export type OpenUiToolRequest = {
  readonly invocationId: string;
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly requestedAt?: string;
};

export function openUiEnvelopeToArtifact(
  envelope: OpenUiProgramEnvelope,
  options: { readonly id: string; readonly principal: Principal; readonly now?: Date },
): SurfaceArtifact {
  if (envelope.program.trim().length === 0) {
    throw new TxtbxValidationError(["OpenUI program must not be empty"]);
  }
  return createSurfaceArtifact(
    {
      format: OPENUI_SURFACE_FORMAT,
      version: envelope.version,
      ...(envelope.title === undefined ? {} : { title: envelope.title }),
      payload: { program: envelope.program },
      capabilities: envelope.tools ?? [],
    },
    options,
  );
}

export function openUiRequestToInvocation(
  artifact: SurfaceArtifact,
  request: OpenUiToolRequest,
): CapabilityInvocation {
  if (artifact.format !== OPENUI_SURFACE_FORMAT) {
    throw new TxtbxValidationError([`surface ${artifact.id} is not an OpenUI artifact`]);
  }
  const binding = artifact.capabilities.find((candidate) => candidate.name === request.toolName);
  if (binding === undefined) {
    throw new TxtbxValidationError([
      `OpenUI tool ${request.toolName} has no capability binding on surface ${artifact.id}`,
    ]);
  }
  return {
    id: request.invocationId,
    principal: { kind: "surface", id: `openui:${artifact.id}`, surfaceId: artifact.id },
    capability: binding.capability,
    arguments: request.arguments,
    surfaceId: artifact.id,
    surfaceBindingName: binding.name,
    requestedAt: request.requestedAt ?? new Date().toISOString(),
  };
}

export function capabilityResultToOpenUiToolResult(result: CapabilityResult): {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: string;
  readonly approvalId?: string;
} {
  if (result.status === "completed") {
    return { ok: true, data: result.value };
  }
  return {
    ok: false,
    error: result.message,
    ...(result.approvalId === undefined ? {} : { approvalId: result.approvalId }),
  };
}
