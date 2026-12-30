import { TaskRecordSchema } from "@txtbx/protocol";
import type { TaskRecord } from "@txtbx/protocol";
import { createSignal, For, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";

export function TaskPanel(props: {
  projectPath: string;
  tasks: ReadonlyMap<string, TaskRecord>;
  connected: boolean;
  hidden: boolean;
}) {
  const [title, setTitle] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [error, setError] = createSignal("");
  let retry: { title: string; requestId: string } | undefined;
  const canAdd = () => props.connected && !adding() && title().trim() !== "";

  async function addTask() {
    if (!canAdd()) {
      return;
    }
    const submittedTitle = title().trim();
    const submission =
      retry?.title === submittedTitle
        ? retry
        : { title: submittedTitle, requestId: crypto.randomUUID() };
    setAdding(true);
    setError("");
    try {
      await post(`${props.projectPath}/tasks`, TaskRecordSchema, submission);
      retry = undefined;
      setTitle("");
    } catch (error_) {
      retry = submission;
      setError(errorMessage(error_));
    } finally {
      setAdding(false);
    }
  }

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
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void addTask();
        }}
      >
        <label for="task-title">Task title</label>
        <div class="actions">
          <input
            id="task-title"
            value={title()}
            readonly={adding()}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
          <button type="submit" disabled={!canAdd()}>
            Add task
          </button>
        </div>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      </form>
    </section>
  );
}
