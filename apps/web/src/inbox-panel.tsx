import { CreateInboxItemResponseSchema } from "@txtbx/protocol";
import type { CreateInboxItemRequest, InboxItem, TaskRecord } from "@txtbx/protocol";
import { createSignal, For, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";

export function InboxPanel(props: {
  projectPath: string;
  inbox: ReadonlyMap<string, InboxItem>;
  tasks: ReadonlyMap<string, TaskRecord>;
  connected: boolean;
  hidden: boolean;
}) {
  const [title, setTitle] = createSignal("");
  const [body, setBody] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal("");
  let retry: CreateInboxItemRequest | undefined;
  const canSend = () => props.connected && !sending() && title().trim() !== "";

  async function sendToInbox() {
    if (!canSend()) {
      return;
    }
    const submittedTitle = title().trim();
    const submittedBody = body().trim() || undefined;
    const submission: CreateInboxItemRequest =
      retry?.title === submittedTitle && retry.body === submittedBody
        ? retry
        : {
            type: "proposal",
            title: submittedTitle,
            ...(submittedBody === undefined ? {} : { body: submittedBody }),
            creationKey: crypto.randomUUID(),
          };
    setSending(true);
    setError("");
    try {
      await post(`${props.projectPath}/inbox`, CreateInboxItemResponseSchema, submission);
      retry = undefined;
      setTitle("");
      setBody("");
    } catch (error_) {
      retry = submission;
      setError(errorMessage(error_));
    } finally {
      setSending(false);
    }
  }

  return (
    <section aria-labelledby="inbox-heading" hidden={props.hidden}>
      <h2 id="inbox-heading">Inbox</h2>
      <Show when={props.inbox.size > 0} fallback={<p>Inbox is empty.</p>}>
        <ul>
          <For each={[...props.inbox.values()]} keyed>
            {(item) => (
              <li class="plain">
                {item.title} — {item.status}
                <Show when={isComplete(item, props.tasks)}> (complete)</Show>
                <Show when={item.statusReason}>{(reason) => <div>{reason()}</div>}</Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void sendToInbox();
        }}
      >
        <label for="inbox-title">Title</label>{" "}
        <input
          id="inbox-title"
          value={title()}
          readonly={sending()}
          onInput={(event) => setTitle(event.currentTarget.value)}
        />
        <div>
          <label for="inbox-body">Body (optional)</label>
          <textarea
            id="inbox-body"
            rows={2}
            value={body()}
            readonly={sending()}
            onInput={(event) => setBody(event.currentTarget.value)}
          />
        </div>
        <div class="actions">
          <button type="submit" disabled={!canSend()}>
            Send to inbox
          </button>
        </div>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      </form>
    </section>
  );
}

function isComplete(item: InboxItem, tasks: ReadonlyMap<string, TaskRecord>): boolean {
  if (item.type !== "proposal" || item.status !== "accepted") {
    return false;
  }
  const linked = [...tasks.values()].filter((task) => task.inboxItemIds.includes(item.id));
  return linked.length > 0 && linked.every((task) => task.status === "done");
}
