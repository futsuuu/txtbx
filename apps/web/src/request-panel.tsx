import { CreateRequestResponseSchema } from "@txtbx/protocol";
import type { CreateRequestRequest, RequestRecord, TaskRecord } from "@txtbx/protocol";
import { createSignal, For, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";

export function RequestPanel(props: {
  projectPath: string;
  requests: ReadonlyMap<string, RequestRecord>;
  tasks: ReadonlyMap<string, TaskRecord>;
  connected: boolean;
  hidden: boolean;
}) {
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [error, setError] = createSignal("");
  let retry: CreateRequestRequest | undefined;
  const canAdd = () => props.connected && !adding() && title().trim() !== "";

  async function addRequest() {
    if (!canAdd()) {
      return;
    }
    const submittedTitle = title().trim();
    const submittedDescription = description().trim() || undefined;
    const submission =
      retry?.title === submittedTitle && retry.description === submittedDescription
        ? retry
        : {
            title: submittedTitle,
            ...(submittedDescription === undefined ? {} : { description: submittedDescription }),
            requestId: crypto.randomUUID(),
          };
    setAdding(true);
    setError("");
    try {
      await post(`${props.projectPath}/requests`, CreateRequestResponseSchema, submission);
      retry = undefined;
      setTitle("");
      setDescription("");
    } catch (error_) {
      retry = submission;
      setError(errorMessage(error_));
    } finally {
      setAdding(false);
    }
  }

  return (
    <section aria-labelledby="requests-heading" hidden={props.hidden}>
      <h2 id="requests-heading">Requests</h2>
      <Show when={props.requests.size > 0} fallback={<p>No requests.</p>}>
        <ul>
          <For each={[...props.requests.values()]} keyed>
            {(request) => (
              <li class="plain">
                {request.title} — {request.status}
                <Show when={isComplete(request, props.tasks)}> (complete)</Show>
                <Show when={request.statusReason}>{(reason) => <div>{reason()}</div>}</Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void addRequest();
        }}
      >
        <label for="request-title">Request title</label>{" "}
        <input
          id="request-title"
          value={title()}
          readonly={adding()}
          onInput={(event) => setTitle(event.currentTarget.value)}
        />
        <div>
          <label for="request-description">Description (optional)</label>
          <textarea
            id="request-description"
            rows={2}
            value={description()}
            readonly={adding()}
            onInput={(event) => setDescription(event.currentTarget.value)}
          />
        </div>
        <div class="actions">
          <button type="submit" disabled={!canAdd()}>
            Add request
          </button>
        </div>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      </form>
    </section>
  );
}

function isComplete(request: RequestRecord, tasks: ReadonlyMap<string, TaskRecord>): boolean {
  if (request.status !== "accepted") {
    return false;
  }
  const linked = [...tasks.values()].filter((task) => task.requestIds.includes(request.id));
  return linked.length > 0 && linked.every((task) => task.status === "done");
}
