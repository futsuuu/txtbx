import type { SurfaceArtifact } from "@txtbx/protocol";

export const OPENUI_SURFACE_FORMAT = "openui";
export const OPENUI_SURFACE_VERSION = "prototype-1";
export const OPENUI_COMPONENTS = {
  Stack: {
    name: "Stack",
    signature: "Stack([component, ...])",
    description: "Vertical group; use it to group multiple components, including other groups.",
  },
  Text: { name: "Text", signature: "Text(text)", description: "Plain text." },
  List: { name: "List", signature: "List([text, ...])", description: "Bullet list of strings." },
  Button: {
    name: "Button",
    signature: "Button(label, action)",
    description: "Run an action on click.",
  },
  TextField: {
    name: "TextField",
    signature: "TextField(name, label, $binding)",
    description: "Plain text input backed by a state binding.",
  },
} as const;

export const OPENUI_PROGRAM_GUIDE = [
  `For the web renderer use format ${OPENUI_SURFACE_FORMAT}, version ${OPENUI_SURFACE_VERSION}, and JSON payload {"program": "<OpenUI Lang source>"}.`,
  'Write one assignment per line, without code fences. Example: root = Stack([Text("Summary"), List(["First", "Second"])])',
  ...Object.values(OPENUI_COMPONENTS).map(
    ({ signature, description }) => `${signature}: ${description}`,
  ),
  'For live data, use data = Query("binding_name", {}) and reference data or its fields. Use only declared capability bindings.',
  'For writes, use change = Mutation("binding_name", {key: value}) and Button("Label", Action([@Run(change)])). Use Query, not the Mutation statement, for display data.',
  'For input, declare a binding such as $value = "" and use it in TextField and mutation arguments.',
].join("\n");

export function getOpenUiProgram(artifact: SurfaceArtifact): string | undefined {
  const { format, version, payload } = artifact;
  if (
    format !== OPENUI_SURFACE_FORMAT ||
    version !== OPENUI_SURFACE_VERSION ||
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  return typeof payload.program === "string" && payload.program.trim() !== ""
    ? payload.program
    : undefined;
}
