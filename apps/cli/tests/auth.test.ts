import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
