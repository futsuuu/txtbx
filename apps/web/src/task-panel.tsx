import type { TaskRecord } from "@txtbx/protocol";
import { For, Show } from "solid-js";

export function TaskPanel(props: { tasks: ReadonlyMap<string, TaskRecord>; hidden: boolean }) {
  return (
    <section aria-labelledby="tasks-heading" hidden={props.hidden}>
      <h2 id="tasks-heading">Tasks</h2>
      <Show when={props.tasks.size > 0} fallback={<p>No tasks.</p>}>
        <ul>
          <For each={[...props.tasks.values()]} keyed>
            {(task) => (
              <li class="plain">
                {task.title} — {task.status.replace("_", " ")}
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
