import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileCredentialStore } from "../src/auth.ts";

describe("FileCredentialStore", () => {
  it("serializes modify and writes a private auth file", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
    const directory = join(temporary, "state");
    const path = join(directory, "auth.json");
    try {
      const store = new FileCredentialStore(path);
      await Promise.all([
        store.modify("openai", async () => ({ type: "api_key", key: "one" })),
        store.modify("anthropic", async () => ({ type: "api_key", key: "two" })),
      ]);
      expect(await store.read("openai")).toEqual({ type: "api_key", key: "one" });
      expect(await store.list()).toHaveLength(2);
      expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty("anthropic");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it("does not create anything when reading and tightens stale directory and temp modes", async ({
    onTestFinished,
  }) => {
    const temporary = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
    onTestFinished(() => rm(temporary, { recursive: true, force: true }));
    const directory = join(temporary, "state");
    const path = join(directory, "auth.json");
    const store = new FileCredentialStore(path);
    expect(await store.read("openai")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(directory);
    await chmod(directory, 0o775);
    const stale = `${path}.${process.pid}.tmp`;
    await writeFile(stale, "stale");
    await chmod(stale, 0o664);
    expect(await store.list()).toEqual([]);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await store.modify("openai", async () => ({ type: "api_key", key: "test" }));
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("tightens an existing auth file and directory on read or list", async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "auth.json");
    const credential = { type: "api_key", key: "test" };
    await writeFile(path, JSON.stringify({ openai: credential }));
    const store = new FileCredentialStore(path);
    for (const read of [() => store.list(), () => store.read("openai")]) {
      await chmod(directory, 0o755);
      await chmod(path, 0o644);
      await read();
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect(await store.read("openai")).toEqual(credential);
  });

  it.skipIf(!constants.O_NOFOLLOW)(
    "refuses to read a symlinked auth file",
    async ({ onTestFinished }) => {
      const directory = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const target = join(directory, "target.json");
      await writeFile(target, "{}");
      await chmod(target, 0o644);
      const path = join(directory, "auth.json");
      await symlink(target, path);
      const store = new FileCredentialStore(path);
      await expect(store.list()).rejects.toThrow(`state file must not be a symlink: ${path}`);
      expect((await stat(target)).mode & 0o777).toBe(0o644);
    },
  );

  it("removes the temporary file and lock if rename fails", async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "auth.json");
    const store = new FileCredentialStore(path);
    await expect(
      store.modify("openai", async () => {
        await mkdir(path);
        return { type: "api_key", key: "test" };
      }),
    ).rejects.toMatchObject({ syscall: "rename" });
    await expect(stat(`${path}.${process.pid}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not run a queued credential mutation aborted before it starts", async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = new FileCredentialStore(join(directory, "auth.json"));
    const first = store.modify("openai", async () => ({ type: "api_key", key: "first" }));
    const controller = new AbortController();
    const second = store.modify("openai", async () => ({ type: "api_key", key: "second" }), {
      signal: controller.signal,
    });
    controller.abort();
    await Promise.all([first, expect(second).rejects.toBe(controller.signal.reason)]);
    expect(await store.read("openai")).toEqual({ type: "api_key", key: "first" });
  });
});
