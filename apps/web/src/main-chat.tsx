import { TxtbxInspectionSchema } from "@txtbx/protocol";
import type { InboxItem, ModelRef } from "@txtbx/protocol";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { errorMessage, readResponse } from "./api.ts";
import { ChatMessage, isChatItem } from "./chat-message.tsx";
import { Composer } from "./composer.tsx";
import { FeedControls, PartialMessage } from "./feed-controls.tsx";
import { InboxList } from "./inbox-panel.tsx";
import { isRunning } from "./timeline-state.ts";
import { mainSchemas, useTimeline } from "./timeline-stream.ts";

const path = "/main";

export function MainChat() {
  const feed = useTimeline(path, mainSchemas);
  const messages = createMemo(() => feed.items().filter(isChatItem));
  const running = createMemo(() => isRunning(feed.state().runState));
  return (
    <>
      <h2>Main chat</h2>
      <MainModel />
      <MainInbox inbox={feed.state().inbox} />
      <section aria-label="Main chat timeline">
        <FeedControls feed={feed} />
        <Show when={feed.state().nextBefore !== null}>
          <p>Showing recent history.</p>
        </Show>
        <Show when={feed.connected() && messages().length === 0 && !feed.state().partial?.text}>
          <p>No messages yet.</p>
        </Show>
        <ol class="timeline">
          <For each={messages()} keyed>
            {(item) => (
              <li>
                <ChatMessage item={item} />
              </li>
            )}
          </For>
          <PartialMessage text={feed.state().partial?.text} />
        </ol>
      </section>
      <Composer
        path={path}
        showPrompt
        connected={feed.connected() && feed.state().runState !== null}
        running={running()}
      />
    </>
  );
}

function MainInbox(props: { inbox: ReadonlyMap<string, InboxItem> }) {
  const items = createMemo(() => {
    const open: Array<InboxItem> = [];
    const processed: Array<InboxItem> = [];
    for (const item of props.inbox.values()) {
      (item.status === "open" ? open : processed).push(item);
    }
    return { open, processed };
  });
  return (
    <section aria-labelledby="main-inbox-heading">
      <h2 id="main-inbox-heading">Inbox</h2>
      <Show when={props.inbox.size > 0} fallback={<p>Inbox is empty.</p>}>
        <Show when={items().open.length > 0}>
          <InboxList items={items().open} />
        </Show>
        <Show when={items().processed.length > 0}>
          <details>
            <summary>Processed ({items().processed.length})</summary>
            <InboxList items={items().processed} />
          </details>
        </Show>
      </Show>
    </section>
  );
}

function MainModel() {
  const [model, setModel] = createSignal<ModelRef>();
  const [error, setError] = createSignal("");
  const controller = new AbortController();
  const { signal } = controller;
  onSettled(() => {
    void inspect();
    return () => controller.abort();
  });

  async function inspect() {
    setError("");
    try {
      const response = await fetch(`/api${path}/snapshot`, { cache: "no-store", signal });
      // Inspection has model metadata; only the cursor-based SSE feed owns chat history.
      const { orchestratorModel } = await readResponse(response, TxtbxInspectionSchema);
      if (!signal.aborted) {
        setModel(orchestratorModel);
      }
    } catch (error_) {
      if (!signal.aborted) {
        setError(errorMessage(error_));
      }
    }
  }

  return (
    <>
      <Show when={model()}>
        {(model) => (
          <p>
            Model: {model().provider}/{model().modelId}
          </p>
        )}
      </Show>
      <Show when={error()}>
        {(message) => (
          <>
            <p role="status">Could not load model status: {message()}</p>
            <button type="button" onClick={() => void inspect()}>
              Retry model status
            </button>
          </>
        )}
      </Show>
    </>
  );
}
