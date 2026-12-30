import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { ListProjectsResponseSchema, parseWire } from "@txtbx/protocol";
import type { CreateProjectRequest, ProjectRecord } from "@txtbx/protocol";

export async function openProjectRegistry(directory: string) {
  await mkdir(directory, { recursive: true });
  const stateDirectory = await realpath(directory);
  const lockPath = join(stateDirectory, "daemon.lock");
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (hasErrorCode(error, "EEXIST")) {
      throw new Error(`daemon state directory is already locked: ${lockPath}`);
    }
    throw error;
  });
  const registryPath = join(stateDirectory, "projects.json");
  const projectsDirectory = join(stateDirectory, "projects");
  let projects: ReadonlyArray<ProjectRecord>;
  try {
    await lock.close();
    projects = await loadProjects(registryPath, projectsDirectory, stateDirectory);
  } catch (error) {
    await unlink(lockPath);
    throw error;
  }
  let pending = Promise.resolve();

  return {
    list: () => projects,
    find: (id: string) => projects.find((project) => project.id === id),
    databasePath: (id: string) => join(projectsDirectory, `${id}.sqlite`),
    create(request: CreateProjectRequest) {
      // Serialize duplicate checks and writes.
      const result = pending.then(async () => {
        if (!isAbsolute(request.root)) {
          throw new ProjectRegistrationError("project root must be an absolute directory path");
        }
        const root = await resolveDirectory(request.root);
        if (root === undefined) {
          throw new ProjectRegistrationError(
            `project root must be an existing directory: ${request.root}`,
          );
        }
        checkStateOutsideRoot(stateDirectory, root);
        if (projects.some((project) => project.root === root)) {
          throw new ProjectRegistrationError(`project root already registered: ${root}`);
        }
        const project: ProjectRecord = {
          id: randomUUID(),
          name: request.name.trim(),
          root,
          createdAt: new Date().toISOString(),
        };
        const updated = [...projects, project];
        const temporaryPath = `${registryPath}.tmp`;
        const temporaryFile = await open(temporaryPath, "w");
        try {
          await temporaryFile.writeFile(`${JSON.stringify(updated, null, 2)}\n`);
          await temporaryFile.sync();
        } finally {
          await temporaryFile.close();
        }
        await rename(temporaryPath, registryPath);
        // Keep memory in sync with the renamed registry even if directory sync fails.
        projects = updated;
        await syncDirectory(stateDirectory);
        return project;
      });
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async close() {
      await pending;
      await unlink(lockPath);
    },
  };
}

async function loadProjects(
  registryPath: string,
  projectsDirectory: string,
  stateDirectory: string,
) {
  const saved = await readFile(registryPath, "utf8").catch((error: unknown) => {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  });
  if (saved === undefined) {
    const entries = await readdir(projectsDirectory, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (!hasErrorCode(error, "ENOENT")) {
          throw error;
        }
        return [];
      },
    );
    if (entries.some((entry) => !entry.isDirectory() && entry.name.endsWith(".sqlite"))) {
      throw new Error(`project registry is missing: ${registryPath} (project SQLite files exist)`);
    }
    return [];
  }

  const projects = parseWire(ListProjectsResponseSchema, JSON.parse(saved));
  const ids = new Set<string>();
  for (const project of projects) {
    const id = project.id.toLowerCase();
    if (ids.has(id)) {
      throw new Error(`duplicate project ID ${project.id} in registry: ${registryPath}`);
    }
    ids.add(id);
    if (!isAbsolute(project.root)) {
      throw new Error(`project root must be absolute in registry ${registryPath}: ${project.root}`);
    }
    checkStateOutsideRoot(stateDirectory, project.root);
    const resolvedRoot = await resolveDirectory(project.root);
    if (resolvedRoot !== undefined && resolvedRoot !== project.root) {
      checkStateOutsideRoot(stateDirectory, resolvedRoot);
    }
  }
  return projects;
}

export class ProjectRegistrationError extends Error {}

function checkStateOutsideRoot(stateDirectory: string, root: string): void {
  const relativeState = relative(root, stateDirectory);
  if (
    !isAbsolute(relativeState) &&
    relativeState !== ".." &&
    !relativeState.startsWith(`..${sep}`)
  ) {
    throw new ProjectRegistrationError(
      `daemon state directory ${stateDirectory} must not be inside project root ${root}`,
    );
  }
}

export async function projectRootIsCurrent(root: string): Promise<boolean> {
  return (await resolveDirectory(root)) === root;
}

async function resolveDirectory(path: string): Promise<string | undefined> {
  try {
    const root = await realpath(path);
    if ((await stat(root)).isDirectory()) {
      return root;
    }
  } catch (error) {
    if (
      !hasErrorCode(
        error,
        "ENOENT",
        "ENOTDIR",
        "EACCES",
        "EPERM",
        "ELOOP",
        "ENAMETOOLONG",
        "ERR_INVALID_ARG_VALUE",
      )
    ) {
      throw error;
    }
  }
  return undefined;
}

async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open a directory with fs.open().
  if (process.platform === "win32") {
    return;
  }
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function hasErrorCode(error: unknown, ...codes: Array<string>): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}
