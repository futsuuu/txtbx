import { access, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AuthContext,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import {
  ensurePrivateDirectory,
  hasErrorCode,
  openStateFile,
  syncDirectory,
  tightenDirectory,
} from "./state-files.ts";

type CredentialFile = Record<string, Credential>;

/**
 * CredentialStore over txtbx's auth.json.
 *
 * OAuth refresh happens inside modify(), so the whole read-modify-write is
 * serialized with an inter-process lock file. This is intentionally small;
 * a production host should use the OS keychain or a secret manager instead.
 */
export class FileCredentialStore implements CredentialStore {
  readonly #path: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return (await this.#readFile())[providerId];
  }

  async list(): Promise<ReadonlyArray<CredentialInfo>> {
    const credentials = await this.#readFile();
    return Object.entries(credentials).map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    { signal }: AuthOperationOptions = {},
  ): Promise<Credential | undefined> {
    return this.#enqueue(() =>
      this.#withLock(async () => {
        const credentials = await this.#readFile();
        // Honor abort before entering the mutation; once started, finish under the lock.
        signal?.throwIfAborted();
        const next = await fn(credentials[providerId]);
        if (next === undefined) {
          return credentials[providerId];
        }
        credentials[providerId] = next;
        await this.#writeFile(credentials);
        return next;
      }, signal),
    );
  }

  async delete(providerId: string): Promise<void> {
    await this.#enqueue(() =>
      this.#withLock(async () => {
        const credentials = await this.#readFile();
        delete credentials[providerId];
        await this.#writeFile(credentials);
      }),
    );
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #readFile(): Promise<CredentialFile> {
    const credentials: CredentialFile = {};
    Object.setPrototypeOf(credentials, null);
    const handle = await openStateFile(this.#path);
    if (handle === undefined) {
      return credentials;
    }
    try {
      await tightenDirectory(dirname(this.#path));
      if ((await handle.stat()).mode & 0o7177) {
        await handle.chmod(0o600);
      }
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return credentials;
      }
      for (const [providerId, credential] of Object.entries(parsed)) {
        if (isCredential(credential)) {
          credentials[providerId] = credential;
        }
      }
      return credentials;
    } finally {
      await handle.close();
    }
  }

  async #writeFile(credentials: CredentialFile): Promise<void> {
    const temporaryPath = `${this.#path}.${process.pid}.tmp`;
    await rm(temporaryPath, { force: true });
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      try {
        await handle.chmod(0o600);
        await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, this.#path);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
    await syncDirectory(dirname(this.#path));
  }

  async #withLock<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    await ensurePrivateDirectory(dirname(this.#path));
    const lockPath = `${this.#path}.lock`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      signal?.throwIfAborted();
      const handle = await open(lockPath, "wx", 0o600).catch((error: unknown) => {
        if (!hasErrorCode(error, "EEXIST") || Date.now() >= deadline) {
          throw error;
        }
      });
      if (handle === undefined) {
        await delay(25);
        continue;
      }
      try {
        await handle.writeFile(String(process.pid));
        return await operation();
      } finally {
        await handle.close();
        await rm(lockPath, { force: true });
      }
    }
  }
}

export const nodeAuthContext: AuthContext = {
  async env(name) {
    return process.env[name];
  },
  async fileExists(path) {
    const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
    try {
      await access(expanded);
      return true;
    } catch {
      return false;
    }
  },
};

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function isCredential(value: unknown): value is Credential {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }
  if (value.type === "api_key") {
    return true;
  }
  return (
    value.type === "oauth" &&
    "refresh" in value &&
    typeof value.refresh === "string" &&
    "access" in value &&
    typeof value.access === "string" &&
    "expires" in value &&
    typeof value.expires === "number"
  );
}
