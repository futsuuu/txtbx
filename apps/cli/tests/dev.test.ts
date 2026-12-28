import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/dev-server.ts", import.meta.url));

it("reuses the daemon on an unchanged reload and rebinds with changed arguments", async () => {
  const { stdout } = await runFixture("reload");
  expect(stdout.match(/daemon listening/g)).toHaveLength(2);
}, 15_000);

it("keeps the daemon when an inline-config restart fails before acquiring a lease", async () => {
  const { stdout, stderr } = await runFixture("failed-inline-reload");
  expect(stderr).toContain("replacement configuration failed");
  expect(stdout.match(/daemon listening/g)).toHaveLength(1);
}, 15_000);

it("exits on SIGINT during a Vite restart", async () => {
  await expect(runFixture("interrupt")).rejects.toMatchObject({
    code: 130,
    stdout: expect.stringContaining("interrupting during restart"),
  });
}, 15_000);

async function runFixture(scenario: string) {
  const root = await mkdtemp(join(tmpdir(), "txtbx-dev-test-"));
  try {
    return await run(process.execPath, [fixture, scenario, root], {
      env: { ...process.env, CI: "true" },
      timeout: 10_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
