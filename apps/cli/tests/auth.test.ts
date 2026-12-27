import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileCredentialStore } from "../src/auth.ts";

describe("FileCredentialStore", () => {
  it("serializes modify and writes a private auth file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "txtbx-auth-"));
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
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
