import type { AssignmentRecord, WorkerTimelineItem } from "@txtbx/protocol";
import { For, Show } from "solid-js";
import { FeedControls, PartialMessage } from "./feed-controls.tsx";
import { MarkdownMessage } from "./markdown-message.tsx";
import { useTimeline, workerSchemas } from "./timeline-stream.ts";

export function WorkerPanel(props: {
  id: string;
  assignment?: AssignmentRecord;
  close: () => void;
}) {
  return (
    <section aria-label="Worker timeline">
      <button type="button" onClick={props.close}>
        Back to coordinator
      </button>
      <h2>Worker</h2>
      <p class="plain">{props.assignment?.assignment.objective}</p>
      <Show
        when={props.assignment?.workerConversationId}
        fallback={<p>Worker timeline not available yet.</p>}
      >
        <WorkerFeed id={props.id} />
      </Show>
    </section>
  );
}

function WorkerFeed(props: { id: string }) {
  const feed = useTimeline(`/assignments/${encodeURIComponent(props.id)}`, workerSchemas);
  return (
    <>
      <FeedControls feed={feed} />
      <ol class="timeline">
        <For each={feed.items()} keyed>
          {(item) => <li>{workerItem(item)}</li>}
        </For>
        <PartialMessage text={feed.state().partial?.text} />
      </ol>
    </>
  );
}

function workerItem(item: WorkerTimelineItem) {
  switch (item.type) {
    case "worker.prompt":
      // The worker prompt is the internal assignment envelope; the panel already shows its objective.
      return <span>Assignment started</span>;
    case "worker.message":
      return (
        <>
          <Show when={item.text}>{(text) => <MarkdownMessage text={text()} />}</Show>
          <Show when={item.toolCalls.length > 0}>
            <div>Tools: {item.toolCalls.map(({ name }) => name).join(", ")}</div>
          </Show>
          <Show when={item.outcome !== "completed"}>
            <div>{item.outcome}</div>
          </Show>
        </>
      );
    case "worker.tool.result":
      return (
        <div>
          {item.name}: {item.isError ? "error" : "completed"}
        </div>
      );
  }
}
