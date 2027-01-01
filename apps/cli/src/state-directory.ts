import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasErrorCode } from "./state-files.ts";

export function defaultStateDirectory(name = "txtbx"): string {
  return resolve(
    process.env.TXTBX_STATE_DIR ||
      join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), name),
  );
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!hasErrorCode(error, "ENOENT") || parent === path) {
      throw error;
    }
    // The state directory may not exist yet, but its ancestors may be symlinks.
    return join(await canonicalPath(parent), basename(path));
  }
}

export function stateIsInsideRoot(stateDirectory: string, root: string): boolean {
  const relativeState = relative(root, stateDirectory);
  return (
    !isAbsolute(relativeState) && relativeState !== ".." && !relativeState.startsWith(`..${sep}`)
  );
}
