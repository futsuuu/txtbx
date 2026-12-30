import { createMemo, createSignal, For, Show } from "solid-js";
import { Composer } from "./composer.tsx";
import { FeedControls, PartialMessage } from "./feed-controls.tsx";
import { RootItem } from "./root-item.tsx";
import { TaskPanel } from "./task-panel.tsx";
import { isRunning } from "./timeline-state.ts";
import { rootSchemas, useTimeline } from "./timeline-stream.ts";
import { WorkerPanel } from "./worker-panel.tsx";

export function App() {
  const feed = useTimeline("", rootSchemas);
  const running = createMemo(() => isRunning(feed.state().runState));
  const tasks = createMemo(() => feed.state().tasks);
  const [selectedWorkId, selectWork] = createSignal<string>();
  const workRecord = createMemo(() => {
    const workId = selectedWorkId();
    return workId === undefined ? undefined : feed.state().works.get(workId);
  });

  return (
    <main>
      <h1>txtbx</h1>
      <TaskPanel
        tasks={tasks()}
        connected={feed.connected()}
        hidden={selectedWorkId() !== undefined}
      />
      <section aria-label="Orchestrator timeline" hidden={selectedWorkId() !== undefined}>
        <FeedControls feed={feed} />
        <ol class="timeline">
          <For each={feed.items()} keyed>
            {(item) => (
              <li>
                <RootItem item={item} openWork={selectWork} approvals={feed.state().approvals} />
              </li>
            )}
          </For>
          <PartialMessage text={feed.state().partial?.text} />
        </ol>
      </section>
      <Show when={selectedWorkId()} keyed>
        {(workId) => (
          <WorkerPanel
            workId={workId}
            workRecord={workRecord()}
            close={() => selectWork(undefined)}
          />
        )}
      </Show>
      <Composer
        showPrompt={selectedWorkId() === undefined}
        connected={feed.connected() && feed.state().runState !== null}
        running={running()}
      />
    </main>
  );
}
