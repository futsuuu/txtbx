import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function defaultStateDirectory(name = "txtbx"): string {
  return resolve(
    process.env.TXTBX_STATE_DIR ||
      join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), name),
  );
}
