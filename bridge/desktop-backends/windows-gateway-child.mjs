import fs from "node:fs/promises";
import { startGateway } from "../../gateway/server.mjs";
import { createEngines } from "../../gateway/engines/index.mjs";
import { acquireDesktopStartLock } from "../desktop-instance.mjs";

// The launcher's IPC channel is the lease. It is never released while the
// enhanced host is running, and it also closes if the launcher crashes.
let directory, gateway, startup, releaseProfile, stopping = false;
process.once("message", message => {
  if (stopping) return;
  ({ directory } = message);
  const { config } = message;
  startup = (async () => {
    let phase = "engine configuration";
    try {
      const engines = await createEngines(config.engines, { env: process.env, nativeCli: config.nativeCli, home: config.home });
      if (stopping) return;
      phase = "profile ownership";
      await fs.mkdir(config.home, { recursive: true, mode: 0o700 });
      if (stopping) return;
      releaseProfile = acquireDesktopStartLock(config.home);
      phase = "listener initialization";
      gateway = await startGateway({ ...config, engines, connectionDirectory: directory });
      if (process.connected) process.send({ endpoint: gateway.endpoint }, () => {});
    } catch {
      if (process.connected) process.send({ failure: phase }, () => {});
    }
  })();
});

process.once("disconnect", async () => {
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 5000);
  try {
    await startup;
    // Remove published capabilities and stop the listener even if one step
    // fails. The parent retries directory removal after observing our exit.
    const results = await Promise.allSettled([
      gateway?.close(),
      directory ? fs.rm(directory, { recursive: true, force: true, maxRetries: 5 }) : undefined,
    ]);
    releaseProfile?.();
    process.exitCode = results.some(result => result.status === "rejected") ? 1 : 0;
  } catch {
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    process.exit(process.exitCode ?? 1);
  }
});
