import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "vite-plus";
import { devDaemon } from "../../src/dev.ts";

const [scenario, root] = process.argv.slice(2);
const inline = scenario === "failed-inline-reload";
const configFile = join(root, "vite.config.mjs");
const pluginUrl = new URL("../../src/dev.ts", import.meta.url);
const probe = createTcpServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const address = probe.address();
assert(address !== null && typeof address !== "string");
const { port } = address;
const healthUrl = `http://127.0.0.1:${port}/health`;
const released = once(probe, "close");
probe.close();
await released;

const gate = new EventEmitter();
let restarting = false;
if (!inline) {
  await writeConfig("before");
}
const vite = await createServer({
  root,
  configFile: inline ? false : configFile,
  configLoader: "native",
  server: { port: 0, watch: null },
  plugins: [
    {
      name: "pause-txtbx-restart",
      async configureServer() {
        if (restarting) {
          if (inline) {
            throw new Error("replacement configuration failed");
          }
          const resume = once(gate, "resume");
          gate.emit("blocked");
          await resume;
        }
      },
    },
    ...(inline ? [devDaemon(daemonArgs("before"))] : []),
  ],
});
try {
  await vite.listen();
  await assertHealthy();

  if (scenario === "reload") {
    await vite.restart();
    await assertHealthy();
    await writeConfig("after");
    await vite.restart();
    await assertHealthy();
    await access(join(root, "after"));
  } else if (inline) {
    restarting = true;
    await vite.restart();
    await assertHealthy();
    restarting = false;
    await vite.restart();
    await assertHealthy();
  } else {
    assert.equal(scenario, "interrupt");
    restarting = true;
    const blocked = once(gate, "blocked");
    const restart = vite.restart();
    await blocked;
    process.stdout.write("interrupting during restart\n");
    assert(process.emit("SIGINT", "SIGINT"));
    await delay(50);
    gate.emit("resume");
    await restart;
    await delay(1000);
    assert.fail("Vite did not exit on SIGINT");
  }
} finally {
  await vite.close();
}
await assert.rejects(fetch(healthUrl));

async function assertHealthy(): Promise<void> {
  const response = await fetch(healthUrl);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
}

function daemonArgs(stateDirectory: string): Array<string> {
  return ["--fake", "--port", String(port), "--state-dir", join(root, stateDirectory)];
}

async function writeConfig(stateDirectory: string): Promise<void> {
  await writeFile(
    configFile,
    `import { devDaemon } from ${JSON.stringify(pluginUrl.href)};
     export default { plugins: [devDaemon(${JSON.stringify(daemonArgs(stateDirectory))})] };`,
  );
}
