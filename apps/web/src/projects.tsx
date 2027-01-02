import { useNavigate } from "@solidjs/router";
import { ListProjectsResponseSchema, ProjectRecordSchema } from "@txtbx/protocol";
import type { ProjectRecord } from "@txtbx/protocol";
import { createSignal, For, onSettled, Show } from "solid-js";
import { errorMessage, post, readResponse } from "./api.ts";

export function projectHref(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

export function Projects() {
  const navigate = useNavigate();
  const lifetime = new AbortController();
  const [projects, setProjects] = createSignal<ReadonlyArray<ProjectRecord>>();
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
      if (!signal.aborted) {
        setProjects(records);
      }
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

  async function createProject() {
    if (!canCreate()) {
      return;
    }
    setCreating(true);
    setError("");
    try {
      const project = await post("/projects", ProjectRecordSchema, {
        name: name().trim(),
        root: root(),
      });
      if (!lifetime.signal.aborted) {
        navigate(projectHref(project.id));
      }
    } catch (error_) {
      if (!lifetime.signal.aborted) {
        setError(errorMessage(error_));
      }
    } finally {
      if (!lifetime.signal.aborted) {
        setCreating(false);
      }
    }
  }

  return (
    <section class="projects" aria-labelledby="projects-heading">
      <h2 id="projects-heading">Projects</h2>
      <Show
        when={projects()}
        fallback={
          <Show when={!error()}>
            <p role="status">Loading projects…</p>
          </Show>
        }
      >
        {(records) => (
          <Show
            when={records().length > 0}
            fallback={<p>No projects. Create one to get started.</p>}
          >
            <ul>
              <For each={records()} keyed>
                {(project) => (
                  <li>
                    <a href={projectHref(project.id)}>{project.name}</a> — {project.root}
                  </li>
                )}
              </For>
            </ul>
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
