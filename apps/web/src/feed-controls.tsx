import { Show } from "solid-js";
import { MarkdownMessage } from "./markdown-message.tsx";
import type { TimelineFeed } from "./timeline-stream.ts";

export function FeedControls<Item extends { readonly itemId: string }>(props: {
  feed: TimelineFeed<Item>;
}) {
  const { feed } = props;
  const status = {
    connecting: "Connecting…",
    reconnecting: "Reconnecting…",
    incompatible: "Incompatible timeline data. Retrying…",
    "not-found": "Timeline not found.",
    connected: "",
  };
  return (
    <>
      <Show when={!feed.connected()}>
        <p role="status">{status[feed.connection()]}</p>
      </Show>
      <Show when={feed.canLoadMore()}>
        <button type="button" disabled={feed.loading()} onClick={() => void feed.loadMore()}>
          {feed.loading() ? "Loading…" : "Load more"}
        </button>
      </Show>
      <Show when={feed.pageError()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </>
  );
}

export function PartialMessage(props: { text: string | undefined }) {
  return (
    <Show when={props.text}>
      {(text) => (
        <li>
          <MarkdownMessage text={text()} streaming />
        </li>
      )}
    </Show>
  );
}
