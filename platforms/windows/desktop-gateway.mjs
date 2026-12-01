import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { assertTypeScriptBuild } from "../../tools/typescript-state.mjs";
import { windowsSystemEnvironment } from "../../bridge/windows-system-environment.mjs";

const runFile = promisify(execFile);
const directoryScript = fileURLToPath(new URL("../../bridge/desktop-backends/windows-gateway-directory.ps1", import.meta.url));
const gatewayChild = fileURLToPath(new URL("../../bridge/desktop-backends/windows-gateway-child.mjs", import.meta.url));
const removeRunDirectory = directory => fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });

async function createRunDirectory() {
  const env = windowsSystemEnvironment();
  const shell = path.join(path.dirname(env.PSModulePath), "powershell.exe");
  const name = `MyCodex-Pilot-${randomUUID()}`;
  try {
    const { stdout } = await runFile(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", directoryScript, name],
      { env, windowsHide: true, timeout: 20_000, encoding: "utf8", maxBuffer: 16 * 1024 });
    const directory = stdout.trim();
    if (!/^[a-z]:[\\/][^\r\n]+$/i.test(directory) || path.basename(directory) !== name) throw new Error("Unexpected run directory.");
    return directory;
  } catch {
    throw new Error("Cannot create a protected Windows gateway run directory in LocalAppData. Check NTFS, Windows PowerShell and the script execution policy.");
  }
}

export async function prepareWindowsPilotGateway({ root, home, selection, nativeCli, inherited }) {
  if (process.platform !== "win32") throw new Error("The Windows pilot gateway requires Windows.");
  const directory = await createRunDirectory();
  return startWindowsPilotGateway({ root, home, selection, nativeCli, inherited, directory });
}

/** Takes ownership of a fresh, already protected run directory. Kept separate
 * from the Windows ACL setup so the process and IPC lifecycle can be tested. */
export async function startWindowsPilotGateway({ root, home, selection, nativeCli, inherited, directory }) {
  if (!path.isAbsolute(directory)) throw new Error("A fresh private Windows gateway run directory is required.");
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (await fs.readdir(directory)).length ||
      (process.getuid && (directoryStat.uid !== process.getuid() || (directoryStat.mode & 0o077))))
    throw new Error("A fresh private Windows gateway run directory is required.");
  let child, exited, observedExit = false, closing;
  const close = () => closing ??= (async () => {
    if (child && !observedExit) {
      if (child.connected) child.disconnect();
      const terminate = setTimeout(() => { if (!observedExit) child.kill(); }, 7000);
      try { await exited; } finally { clearTimeout(terminate); }
    }
    await removeRunDirectory(directory);
  })();
  try {
    assertTypeScriptBuild(root);
    const [{ cliEnvironment }, { connectGateway }] = await Promise.all([
      import("../../gateway/engines/index.mjs"), import("../../gateway/ipc.mjs"),
    ]);
    if (typeof home !== "string" || !path.isAbsolute(home) || typeof nativeCli !== "string" || !path.isAbsolute(nativeCli) ||
        (process.platform === "win32" && !/\.exe$/i.test(nativeCli)) ||
        !(await fs.stat(nativeCli).catch(() => null))?.isFile())
      throw new Error("The Windows pilot requires an absolute native Codex CLI executable and profile path.");
    const { engines, defaultEngine, spine } = selection.gateway;
    const config = { home, transport: "loopback-hmac", token: randomBytes(32).toString("hex"), generation: randomUUID(),
      configGeneration: selection.generation, frontend: "routed-stdio.mjs", nativeCli, engines, defaultEngine, ...(spine ? { spine } : {}) };
    child = fork(gatewayChild, [], { cwd: root, env: cliEnvironment(inherited, "win32"),
      execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    exited = new Promise(resolve => {
      const finished = () => { observedExit = true; resolve(); };
      child.once("exit", finished);
      child.once("error", () => { if (child.pid === undefined) finished(); });
    });
    // The child can fail to spawn, or report failure before a connection file
    // is published. Only readiness from this very IPC child is accepted.
    config.endpoint = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("Windows gateway startup timed out.")), 30_000);
      const fail = error => { clearTimeout(deadline); reject(error); };
      child.on("error", fail);
      child.once("exit", () => fail(new Error("Windows gateway exited during startup.")));
      child.once("message", message => {
        clearTimeout(deadline);
        if (["engine configuration", "profile ownership", "listener initialization"].includes(message?.failure))
          reject(new Error(`Windows gateway failed during ${message.failure}.`));
        else if (typeof message?.endpoint === "string") resolve(message.endpoint);
        else reject(new Error("Windows gateway returned invalid readiness evidence."));
      });
      child.send({ config, directory }, error => { if (error) fail(error); });
    });
    const socket = await connectGateway(config);
    socket.destroy();
    const connectionFile = path.join(directory, "connection.json");
    await fs.writeFile(connectionFile, JSON.stringify(config), { flag: "wx", mode: 0o600 });
    if (observedExit || child.exitCode !== null || child.signalCode !== null) throw new Error("Windows gateway exited during startup.");
    void exited.then(close).catch(() => {});
    return { directory, connectionFile, close };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], `${error.message} Gateway cleanup failed.`); }
    throw error;
  }
}
