import { createMemo, createSignal, For, Show } from "solid-js";
import { Composer } from "./composer.tsx";
import { FeedControls, PartialMessage } from "./feed-controls.tsx";
import { RootItem } from "./root-item.tsx";
import { isRunning } from "./timeline-state.ts";
import { rootSchemas, useTimeline } from "./timeline-stream.ts";
import { WorkerPanel } from "./worker-panel.tsx";

export function App() {
  const feed = useTimeline("", rootSchemas);
  const running = createMemo(() => isRunning(feed.state().runState));
  const [selected, select] = createSignal<string>();
  const assignment = createMemo(() => {
    const id = selected();
    return id === undefined ? undefined : feed.state().assignments.get(id);
  });

  return (
    <main>
      <h1>txtbx</h1>
      <section aria-label="Coordinator timeline" hidden={selected() !== undefined}>
        <FeedControls feed={feed} />
        <ol class="timeline">
          <For each={feed.items()} keyed>
            {(item) => (
              <li>
                <RootItem item={item} openAssignment={select} approvals={feed.state().approvals} />
              </li>
            )}
          </For>
          <PartialMessage text={feed.state().partial?.text} />
        </ol>
      </section>
      <Show when={selected()} keyed>
        {(id) => <WorkerPanel id={id} assignment={assignment()} close={() => select(undefined)} />}
      </Show>
      <Composer
        showPrompt={selected() === undefined}
        connected={feed.connected() && feed.state().runState !== null}
        running={running()}
      />
    </main>
  );
}
