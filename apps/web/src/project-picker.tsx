import { ListProjectsResponseSchema, ProjectRecordSchema } from "@txtbx/protocol";
import type { ProjectRecord } from "@txtbx/protocol";
import { createSignal, For, onSettled, Show } from "solid-js";
import { errorMessage, post, readResponse } from "./api.ts";

const SELECTION_KEY = "txtbx.project";

function savedSelection(): string | null {
  try {
    return localStorage.getItem(SELECTION_KEY);
  } catch {
    return null;
  }
}

export function ProjectPicker(props: { selectProject: (projectId: string | undefined) => void }) {
  const lifetime = new AbortController();
  const [projects, setProjects] = createSignal<ReadonlyArray<ProjectRecord>>();
  const [selectedId, setSelectedId] = createSignal<string>();
  const [name, setName] = createSignal("");
  const [root, setRoot] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [creating, setCreating] = createSignal(false);
  const [error, setError] = createSignal("");
  const busy = () => loading() || creating();
  const canCreate = () => projects() !== undefined && !busy() && !!name().trim() && !!root().trim();

  onSettled(() => {
    void loadProjects();
    return () => lifetime.abort();
  });

  async function loadProjects() {
    if (busy()) {
      return;
    }
    const { signal } = lifetime;
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/projects", { signal, cache: "no-store" });
      const records = await readResponse(response, ListProjectsResponseSchema);
      if (signal.aborted) {
        return;
      }
      setProjects(records);
      const preferredId = selectedId() ?? savedSelection();
      const project = records.find(({ id }) => id === preferredId) ?? records[0];
      select(project?.id);
    } catch (error_) {
      if (!signal.aborted) {
        setError(errorMessage(error_));
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
      }
    }
  }

  function select(projectId: string | undefined) {
    setSelectedId(projectId);
    props.selectProject(projectId);
    if (projectId === undefined) {
      return;
    }
    try {
      localStorage.setItem(SELECTION_KEY, projectId);
    } catch {
      // Storage can be blocked by browser settings. Selection still works.
    }
  }

  async function createProject() {
    const existing = projects();
    if (existing === undefined || !canCreate()) {
      return;
    }
    setCreating(true);
    setError("");
    try {
      const project = await post("/projects", ProjectRecordSchema, {
        name: name().trim(),
        root: root(),
      });
      setProjects([...existing, project]);
      select(project.id);
      setName("");
      setRoot("");
    } catch (error_) {
      setError(errorMessage(error_));
    } finally {
      setCreating(false);
    }
  }

  return (
    <section class="projects" aria-label="Projects">
      <Show
        when={projects()}
        fallback={
          <Show when={!error()}>
            <p>Loading projects…</p>
          </Show>
        }
      >
        {(records) => (
          <Show
            when={records().length > 0}
            fallback={<p>No projects. Create one to get started.</p>}
          >
            <label for="project-selection">Project</label>{" "}
            <select id="project-selection" onChange={(event) => select(event.currentTarget.value)}>
              <For each={records()} keyed>
                {(project) => (
                  <option value={project.id} selected={project.id === selectedId()}>
                    {project.name} — {project.root}
                  </option>
                )}
              </For>
            </select>
          </Show>
        )}
      </Show>
      <button type="button" disabled={busy()} onClick={() => void loadProjects()}>
        Refresh projects
      </button>
      <form
        class="actions"
        onSubmit={(event) => {
          event.preventDefault();
          void createProject();
        }}
      >
        <label>
          Project name
          <input
            value={name()}
            readonly={creating()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label>
          Project root
          <input
            value={root()}
            readonly={creating()}
            onInput={(event) => setRoot(event.currentTarget.value)}
            placeholder="/path/to/workspace"
          />
        </label>
        <button type="submit" disabled={!canCreate()}>
          Create project
        </button>
      </form>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </section>
  );
}
