import type { Environment, Plugin, ViteDevServer } from "vite-plus";
import { defaultStateDirectory } from "./state-directory.ts";

type Lease = { server: ViteDevServer; argv: Array<string>; key: string };

// Vite config reloads create the replacement server before closing the old one.
const leases = new Set<Lease>();
let active: { key: string; close(): Promise<void> } | undefined;
let pending = Promise.resolve();
let stopping = false;

export function devDaemon(argv: Array<string> = []): Plugin {
  const options = ["--state-dir", defaultStateDirectory("txtbx-dev"), ...argv];
  const key = JSON.stringify(options);
  const owned = new WeakMap<Environment, Lease>();
  return {
    name: "txtbx-dev-daemon",
    apply: (_config, { command, isPreview, mode }) =>
      command === "serve" && !isPreview && mode !== "test",
    async configureServer(server) {
      if (stopping) {
        return;
      }
      if (leases.size === 0) {
        process.off("SIGINT", interrupt);
        process.once("SIGINT", interrupt);
      }
      const lease = { server, argv: options, key };
      owned.set(server.environments.client, lease);
      leases.add(lease);
      await reconcile();
    },
    async closeBundle() {
      // A failed replacement may never reach configureServer. Only release
      // the lease for the client environment that is actually closing.
      const lease = owned.get(this.environment);
      if (lease === undefined) {
        return;
      }
      owned.delete(this.environment);
      leases.delete(lease);
      try {
        await reconcile();
      } catch (error) {
        // Vite settles environment teardown errors without reporting them.
        lease.server.config.logger.error(error instanceof Error ? error.message : String(error));
      } finally {
        if (leases.size === 0) {
          process.off("SIGINT", interrupt);
        }
      }
    },
  };
}

function reconcile(): Promise<void> {
  const next = [...leases].at(-1);
  const update = pending.then(async () => {
    const target = stopping ? undefined : next;
    if (active?.key === target?.key) {
      return;
    }
    const previous = active;
    active = undefined;
    // A changed config may still bind the same port or use the same state directory.
    await previous?.close();
    if (target === undefined || stopping || !leases.has(target)) {
      return;
    }
    const { openCliDaemon } = await import("./main.ts");
    if (!stopping && leases.has(target)) {
      const daemon = await openCliDaemon(target.argv);
      active = { key: target.key, close: daemon.close };
    }
  });
  // Let Vite report the failure; closing that environment can restore the old config.
  pending = update.catch(() => {});
  return update;
}

function interrupt(): void {
  stopping = true;
  void shutdown();
}

async function shutdown(): Promise<void> {
  try {
    const results = await Promise.allSettled([...leases].map(({ server }) => server.close()));
    await reconcile();
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
    // A restart already in progress can listen again after both close calls.
    process.exit(130);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
