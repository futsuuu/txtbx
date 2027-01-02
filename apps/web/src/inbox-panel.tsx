import {
  CreateInboxItemResponseSchema,
  INBOX_ITEM_TYPES,
  InboxItemTypeSchema,
  isProposalComplete,
} from "@txtbx/protocol";
import type { CreateInboxItemRequest, InboxItem, InboxItemType, TaskRecord } from "@txtbx/protocol";
import { createSignal, For, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";
import { projectHref } from "./projects.tsx";

export function InboxList(props: {
  items: ReadonlyArray<InboxItem>;
  tasks?: ReadonlyMap<string, TaskRecord>;
}) {
  return (
    <ul>
      <For each={props.items} keyed>
        {(item) => (
          <li class="plain">
            {item.title} — {item.type}/{item.status}
            <Show when={props.tasks && isProposalComplete(item, props.tasks.values())}>
              {" "}
              (complete)
            </Show>
            <Show when={item.projectId}>
              {(id) => (
                <div>
                  Project: <a href={projectHref(id())}>{id()}</a>
                </div>
              )}
            </Show>
            <Show when={item.body}>{(text) => <div>{text()}</div>}</Show>
            <Show when={item.statusReason}>{(reason) => <div>{reason()}</div>}</Show>
            <Show when={item.relatedId}>{(id) => <div>Related item: {id()}</div>}</Show>
          </li>
        )}
      </For>
    </ul>
  );
}

export function InboxPanel(props: {
  projectPath: string;
  inbox: ReadonlyMap<string, InboxItem>;
  tasks: ReadonlyMap<string, TaskRecord>;
  connected: boolean;
  hidden: boolean;
}) {
  const [type, setType] = createSignal<InboxItemType>("proposal");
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
    const submittedType = type();
    const submittedTitle = title().trim();
    const submittedBody = body().trim() || undefined;
    const submission: CreateInboxItemRequest =
      retry?.type === submittedType &&
      retry.title === submittedTitle &&
      retry.body === submittedBody
        ? retry
        : {
            type: submittedType,
            title: submittedTitle,
            ...(submittedBody === undefined ? {} : { body: submittedBody }),
            creationKey: crypto.randomUUID(),
          };
    setSending(true);
    setError("");
    try {
      await post(`${props.projectPath}/inbox`, CreateInboxItemResponseSchema, submission);
      retry = undefined;
      setType("proposal");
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
        <InboxList items={[...props.inbox.values()]} tasks={props.tasks} />
      </Show>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void sendToInbox();
        }}
      >
        <div>
          <label for="inbox-type">Type</label>{" "}
          <select
            id="inbox-type"
            disabled={sending()}
            value={type()}
            onChange={(event) => {
              const selected = InboxItemTypeSchema.safeParse(event.currentTarget.value);
              if (selected.success) {
                setType(selected.data);
              }
            }}
          >
            <For each={INBOX_ITEM_TYPES} keyed>
              {(option) => (
                <option value={option}>{option[0].toUpperCase() + option.slice(1)}</option>
              )}
            </For>
          </select>
        </div>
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
