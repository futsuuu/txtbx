import { evaluate } from "@openuidev/lang-core";
import type { ActionPlan } from "@openuidev/lang-core";
import { OPENUI_COMPONENTS } from "@txtbx/surface-openui";
import {
  action,
  createLibrary,
  defineComponent,
  reactive,
  RenderNode,
  useStateField,
  useOpenUI,
} from "openui-solid";
import { createContext, For, useContext } from "solid-js";
import { z } from "zod/v4";

export const SurfaceAction = createContext<{
  disabled: () => boolean;
  run: (
    action: (mutate: (name: unknown, args: unknown) => Promise<boolean>) => Promise<void>,
  ) => Promise<void>;
}>();

const Text = defineComponent({
  ...OPENUI_COMPONENTS.Text,
  props: z.object({ text: z.string() }),
  component: (p) => <div class="plain">{p.props.text}</div>,
});

const List = defineComponent({
  ...OPENUI_COMPONENTS.List,
  props: z.object({ items: z.array(z.string()) }),
  component: (p) => (
    <ul>
      <For each={p.props.items}>{(item) => <li>{item}</li>}</For>
    </ul>
  ),
});

const Button = defineComponent({
  ...OPENUI_COMPONENTS.Button,
  props: z.object({ label: z.string(), action: action() }),
  component: (p) => {
    const ui = useOpenUI();
    const actions = useContext(SurfaceAction);

    async function click() {
      // action() describes legacy JSON in its types; the renderer also supplies ActionPlan.
      const plan = p.props.action as ActionPlan | typeof p.props.action;
      if (!plan) {
        return;
      }
      await actions.run(async (mutate) => {
        if (!("steps" in plan)) {
          await ui.triggerAction(p.props.label, undefined, plan);
          return;
        }
        for (const step of plan.steps) {
          if (step.type !== "run" || step.refType !== "mutation") {
            await ui.triggerAction(p.props.label, undefined, { steps: [step] });
            continue;
          }
          const statement = ui
            .getParseResult()
            ?.mutationStatements.find(({ statementId }) => statementId === step.statementId);
          if (!statement?.toolAST) {
            throw new Error("Invalid surface action");
          }
          const name = evaluate(statement.toolAST, ui.evaluationContext);
          const args = statement.argsAST ? evaluate(statement.argsAST, ui.evaluationContext) : {};
          if (!(await mutate(name, args))) {
            return;
          }
        }
      });
    }
    return (
      <button
        type="button"
        disabled={!p.props.action || actions.disabled()}
        onClick={() => void click()}
      >
        {p.props.label}
      </button>
    );
  },
});

const TextField = defineComponent({
  ...OPENUI_COMPONENTS.TextField,
  props: z.object({ name: z.string(), label: z.string(), value: reactive(z.string()) }),
  component: (p) => {
    const field = useStateField(
      () => p.props.name,
      () => p.props.value,
    );
    return (
      <label>
        {p.props.label}{" "}
        <input
          name={field.name}
          value={typeof field.value === "string" ? field.value : ""}
          onInput={(event) => field.setValue(event.currentTarget.value)}
        />
      </label>
    );
  },
});

const stackProps = z.object({
  get children(): z.ZodArray<z.ZodType> {
    return z.array(z.union([Text.ref, List.ref, Button.ref, TextField.ref, stackProps]));
  },
});
const Stack = defineComponent({
  ...OPENUI_COMPONENTS.Stack,
  props: stackProps,
  component: (p) => (
    <div class="stack">
      <RenderNode value={p.props.children} />
    </div>
  ),
});

export const surfaceLibrary = createLibrary({
  components: [Stack, Text, List, Button, TextField],
});
