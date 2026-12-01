import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { assertTypeScriptBuild } from "../../tools/typescript-state.mjs";
import { windowsSystemEnvironment } from "../../bridge/windows-system-environment.mjs";
import { inspectWindowsCurrentHost, sameWindowsPilotPath as samePath } from "./current-host.mjs";

const markerName = "shim-initialized.json";
const shimName = "mycodex-codex.exe";
const prefix = "CCODEX_WINDOWS_PILOT_";
const aliasSuffix = /\\Microsoft\\WindowsApps\\OpenAI\.Codex_2p2nqsd0c76g0\\chatgpt-desktop\.exe$/i;
const birthPattern = /^windows:[1-9]\d+$/;

export function windowsPilotEnvironment(inherited, routing) {
  const env = { ...inherited };
  const get = key => Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];
  const codexHome = get("CODEX_HOME");
  if (get("CODEX_ELECTRON_USER_DATA_PATH") || get("CODEX_ELECTRON_RESOURCES_PATH") ||
      samePath(codexHome, get("CODEX_COPILOT_HOME")))
    throw new Error("Remove inherited Desktop/profile overrides before the pilot.");
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (/^(?:CCODEX_|CODEX_COPILOT_|NODE_REPL_)/.test(key) ||
        ["CODEX_CLI_PATH", "CODEX_APP_SERVER_FORCE_CLI", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"].includes(key)) delete env[name];
  }
  return { ...env, ...routing };
}

const gatewayAtRuntime = async options => {
  const { prepareWindowsPilotGateway } = await import("./desktop-gateway.mjs");
  return prepareWindowsPilotGateway(options);
};

function compileWindowsPilotShim({ root, directory, shim, inherited }) {
  const env = windowsSystemEnvironment(inherited);
  const system = Object.entries(env).find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1];
  if (!system) throw new Error("SystemRoot is unavailable.");
  const shell = path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const framework = path.join(system, "Microsoft.NET", "Framework64", "v4.0.30319");
  const compiler = path.join(framework, "csc.exe");
  if (!fs.statSync(compiler, { throwIfNoEntry: false })?.isFile()) throw new Error("System Framework64 C# compiler is unavailable.");
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const command = "& " + [compiler, "/nologo", "/noconfig", "/target:exe", "/platform:x64", "/optimize+",
    `/reference:${path.join(framework, "System.dll")}`, `/out:${shim}`, path.join(root, "src", "WindowsPilotShim.cs")].map(quote).join(" ");
  const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    path.join(root, "tools", "Invoke-HeavyTask.ps1"), command], {
    cwd: directory, env, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024, encoding: "utf8",
  });
  if (result.status !== 0 || result.error || !fs.statSync(shim, { throwIfNoEntry: false })?.isFile())
    throw new Error("System C# compilation failed. Check Framework64 csc.exe and the repository PowerShell wrapper.");
}

function waitForChild(child) {
  const spawned = new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const exited = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  return { spawned, exited };
}

function packagePath(host, earlier) {
  if (host.status !== "activation-unvalidated" || !host.nonElevated)
    throw new Error(`Windows registration or non-elevated token could not be verified (${host.status}).`);
  const alias = host.alias?.path;
  if (!host.alias?.packageLink || !samePath(alias, alias) || !aliasSuffix.test(path.win32.normalize(alias)))
    throw new Error("The registered package-family execution alias is missing or its reparse tag could not be confirmed.");
  if (earlier && (host.package.fullName !== earlier.package.fullName ||
      !samePath(host.executable, earlier.executable) || !samePath(earlier.alias.path, alias)))
    throw new Error("The registered package or alias changed during startup.");
  return alias;
}

function refuseBusy(host) {
  if (host.processState !== "none-observed" || host.observedBundledCliCount !== 0)
    throw new Error("A possible ChatGPT/Codex host is active. Quit it normally and run the inspection again.");
}

function readMarker(file, nonce) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) throw new Error("Unexpected shim marker.");
  if (!stat.size) return null;
  let value;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  if (value?.nonce !== nonce || !Number.isSafeInteger(value.shimPid) || value.shimPid < 1)
    throw new Error("Shim marker is not bound to this launch.");
  return value.shimPid;
}

function verifiedHost(host, original, pid, { pending = false } = {}) {
  packagePath(host, original);
  const identity = host.running?.find(item => item.pid === pid && birthPattern.test(item.lifetime) &&
    samePath(item.executable, original.executable) && item.aumid === original.aumid);
  if (!identity && !pending) throw new Error("Alias child PID does not match the registered app identity.");
  return identity;
}

function belongsToHost(chain, shimPid, shim, owned) {
  // Win32_Process.CreationDate has microsecond precision. GetProcessTimes uses 100 ns.
  const micros = value => birthPattern.test(value) ? BigInt(value.slice(8)) / 10n : null;
  return Array.isArray(chain) && chain[0]?.pid === shimPid && samePath(chain[0].executable, shim) &&
    chain.slice(1).some(item => item.pid === owned.pid && samePath(item.executable, owned.executable) &&
      micros(item.lifetime) === micros(owned.lifetime));
}

/** Foreground owner of one experimental Desktop launch and its private gateway. */
export async function runWindowsPilot({ root, selection, inherited, platform = process.platform, arch = process.arch,
  inspect = inspectWindowsCurrentHost, build = assertTypeScriptBuild, prepare = gatewayAtRuntime,
  compile = compileWindowsPilotShim, start = spawn, read = readMarker, pause = sleep,
  identityMs = 10_000, handshakeMs = 90_000,
  report = event => console.log(JSON.stringify(event)), signals = process, bindingsPath = path } = {}) {
  let stage = "preflight", launched = false, gateway, child, stopped = false, stop, failure;
  const stopping = new Promise(resolve => { stop = () => { stopped = true; resolve(); }; });
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);
  const phase = name => { stage = name; report({ windowsPilot: name }); };
  try {
    phase("preflight");
    if (platform !== "win32" || arch !== "x64") throw new Error("Windows 11 x64 and x64 Node are required.");
    const checked = () => inspect({ appPath: selection.desktopApp, pilot: true });
    const host = checked();
    packagePath(host);
    refuseBusy(host);
    const clean = windowsPilotEnvironment(inherited, {});
    build(root);
    phase("gateway");
    gateway = await prepare({ root, home: selection.home, selection, nativeCli: host.bundledCli.path, inherited: clean });
    const { directory, connectionFile } = gateway;
    if (typeof directory !== "string" || typeof connectionFile !== "string" ||
        !bindingsPath.isAbsolute(directory) || !bindingsPath.isAbsolute(connectionFile) ||
        !samePath(bindingsPath.dirname(connectionFile), directory))
      throw new Error("Pilot gateway did not supply absolute private bindings.");
    const shim = bindingsPath.join(directory, shimName);
    const marker = bindingsPath.join(directory, markerName);
    phase("shim-build");
    await compile({ root, directory, shim, inherited: clean });
    const nonce = randomUUID();
    const env = windowsPilotEnvironment(clean, {
      CODEX_CLI_PATH: shim, CCODEX_NATIVE_CLI: host.bundledCli.path, CCODEX_GATEWAY_CONNECTION: connectionFile,
      [prefix + "NODE"]: process.execPath,
      [prefix + "FRONTEND"]: bindingsPath.join(root, "platforms", "windows", "pilot-frontend.mjs"),
      [prefix + "MARKER"]: marker, [prefix + "NONCE"]: nonce,
    });

    phase("activate");
    const latest = checked();
    const alias = packagePath(latest, host);
    refuseBusy(latest);
    if (stopped) throw new Error("Pilot cancelled before Desktop activation.");
    child = start(alias, [], { env, detached: true, stdio: "ignore", windowsHide: false, shell: false });
    const { spawned, exited } = waitForChild(child);
    await spawned;
    launched = true;

    phase("host-identity");
    const childIsLive = () => !stopped && child.exitCode === null && child.signalCode === null;
    const identityDeadline = Date.now() + identityMs;
    let original;
    while (childIsLive() && Date.now() < identityDeadline) {
      original = verifiedHost(checked(), host, child.pid, { pending: true });
      if (original) break;
      await Promise.race([pause(250), exited, stopping]);
    }
    if (!original) throw new Error("Alias child PID did not acquire the registered app identity within the startup window.");
    phase("shim-handshake");
    const deadline = Date.now() + handshakeMs;
    let handshake = false;
    while (childIsLive() && Date.now() < deadline) {
      const shimPid = read(marker, nonce);
      if (shimPid) {
        const evidence = inspect({ appPath: selection.desktopApp, pilot: true, shimPid });
        const observed = verifiedHost(evidence, host, child.pid);
        if (original.lifetime === observed.lifetime && belongsToHost(evidence.shimLineage, shimPid, shim, observed)) {
          handshake = true;
          break;
        }
        throw new Error("Shim process ancestry does not match the newly launched official app.");
      }
      await Promise.race([pause(250), exited, stopping]);
    }
    if (!handshake) throw new Error("No native app-server initialize response through this pilot shim. Confirm Windows-native agent mode and open Codex during the wait.");
    phase("ready");
    report({ windowsPilot: "verified", applicationVersion: host.package.version, nativeHandshake: true, rendererVerified: false });
    await Promise.race([exited, stopping]);
    return { windowsPilot: stopped ? "stopped" : "desktop-exited", nativeHandshake: true, rendererVerified: false };
  } catch (cause) {
    const detail = cause?.message || "Unknown failure.";
    const guidance = launched ? " Quit the trial window normally, then use the official Start menu entry." : " Use the official Start menu entry.";
    failure = Object.assign(new Error(`Windows pilot [${stage}]: ${detail}${guidance}`, { cause }), { code: "WINDOWS_PILOT_FAILED", stage });
    throw failure;
  } finally {
    signals.off("SIGINT", stop);
    signals.off("SIGTERM", stop);
    try { if (gateway) await gateway.close(); }
    catch (cause) {
      const detail = "Windows pilot [cleanup]: The private gateway directory could not be removed. Quit the trial window normally.";
      if (failure) report({ windowsPilot: "cleanup-pending", detail });
      else throw Object.assign(new Error(detail, { cause }), { code: "WINDOWS_PILOT_FAILED", stage: "cleanup" });
    }
    finally { child?.unref(); }
  }
}

export { compileWindowsPilotShim };
