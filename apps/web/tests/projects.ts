import type { ProjectRecord } from "@txtbx/protocol";

export const firstProject: ProjectRecord = {
  id: "a0000000-0000-4000-8000-000000000001",
  name: "First",
  root: "/first",
  createdAt: "2026-12-28T00:00:00.000Z",
};
export const secondProject: ProjectRecord = {
  ...firstProject,
  id: "a0000000-0000-4000-8000-000000000002",
  name: "Second",
  root: "/second",
};
export const projectPath = `/projects/${firstProject.id}`;
