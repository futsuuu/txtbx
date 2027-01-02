import { useParams } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Composer } from "./composer.tsx";
import { FeedControls, PartialMessage } from "./feed-controls.tsx";
import { projectHref } from "./projects.tsx";
import { RequestPanel } from "./request-panel.tsx";
import { RootItem } from "./root-item.tsx";
import { TaskPanel } from "./task-panel.tsx";
import { isRunning } from "./timeline-state.ts";
import { rootSchemas, useTimeline } from "./timeline-stream.ts";
import { WorkerPanel } from "./worker-panel.tsx";

export function Project() {
  const params = useParams();
  return (
    <>
      <h2>Project</h2>
      <Show when={params.projectId} keyed>
        {(id) => <ProjectWorkspace projectPath={projectHref(id)} />}
      </Show>
    </>
  );
}

function ProjectWorkspace(props: { projectPath: string }) {
  const projectPath = props.projectPath;
  const feed = useTimeline(projectPath, rootSchemas);
  const running = createMemo(() => isRunning(feed.state().runState));
  const workRunning = createMemo(() =>
    [...feed.state().works.values()].some(({ status }) => status === "running"),
  );
  const requests = createMemo(() => feed.state().requests);
  const tasks = createMemo(() => feed.state().tasks);
  const [selectedWorkId, selectWork] = createSignal<string>();
  const workRecord = createMemo(() => {
    const workId = selectedWorkId();
    return workId === undefined ? undefined : feed.state().works.get(workId);
  });

  return (
    <Show
      when={feed.connection() !== "not-found"}
      fallback={<p role="status">Project not found.</p>}
    >
      <RequestPanel
        projectPath={projectPath}
        requests={requests()}
        tasks={tasks()}
        connected={feed.connected()}
        hidden={selectedWorkId() !== undefined}
      />
      <TaskPanel tasks={tasks()} hidden={selectedWorkId() !== undefined} />
      <section aria-label="Orchestrator timeline" hidden={selectedWorkId() !== undefined}>
        <FeedControls feed={feed} />
        <ol class="timeline">
          <For each={feed.items()} keyed>
            {(item) => (
              <li>
                <RootItem
                  projectPath={projectPath}
                  item={item}
                  openWork={selectWork}
                  approvals={feed.state().approvals}
                />
              </li>
            )}
          </For>
          <PartialMessage text={feed.state().partial?.text} />
        </ol>
      </section>
      <Show when={selectedWorkId()} keyed>
        {(workId) => (
          <WorkerPanel
            projectPath={projectPath}
            workId={workId}
            workRecord={workRecord()}
            close={() => selectWork(undefined)}
          />
        )}
      </Show>
      <Composer
        path={projectPath}
        showPrompt={selectedWorkId() === undefined}
        connected={feed.connected() && feed.state().runState !== null}
        running={running()}
        workRunning={workRunning()}
      />
    </Show>
  );
}
