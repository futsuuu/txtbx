import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasErrorCode, openStateFile, syncDirectory, tightenFile } from "./state-files.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Called with the daemon lock held in an already private state directory.
export async function loadInstallationId(directory: string): Promise<string> {
  const path = join(directory, "installation-id");
  const id = randomUUID();
  const options = { flag: "wx", mode: 0o600, flush: true } as const;
  try {
    await writeFile(path, `${id}\n`, options);
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
    const existing = await openStateFile(path);
    if (existing !== undefined) {
      try {
        await tightenFile(existing);
        const value = (await existing.readFile("utf8")).trim();
        if (UUID.test(value)) {
          return value;
        }
      } finally {
        await existing.close();
      }
    }
    const temporaryPath = `${path}.${id}.tmp`;
    await writeFile(temporaryPath, `${id}\n`, options);
    try {
      await rename(temporaryPath, path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }
  await syncDirectory(directory);
  return id;
}
