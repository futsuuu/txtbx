import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

export async function tightenFile(handle: FileHandle): Promise<void> {
  if ((await handle.stat()).mode & 0o7177) {
    await handle.chmod(0o600);
  }
}

export async function tightenDirectory(path: string): Promise<void> {
  if ((await stat(path)).mode & 0o7077) {
    await chmod(path, 0o700);
  }
}

export async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await tightenDirectory(path);
}

export async function openStateFile(path: string) {
  try {
    // Where O_NOFOLLOW isn't available, reject symlinks with a best-effort check.
    if (!constants.O_NOFOLLOW && (await lstat(path)).isSymbolicLink()) {
      throw new Error(`state file must not be a symlink: ${path}`);
    }
    return await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    if (hasErrorCode(error, "ELOOP")) {
      throw new Error(`state file must not be a symlink: ${path}`, { cause: error });
    }
    throw error;
  }
}

export async function syncDirectory(path: string): Promise<void> {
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

export function hasErrorCode(error: unknown, ...codes: Array<string>): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}
