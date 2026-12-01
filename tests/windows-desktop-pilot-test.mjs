import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { launchDesktop } from "../bridge/desktop-launch.mjs";
import { resolveDesktopMode } from "../bridge/desktop-mode.mjs";
import { compileWindowsPilotShim, runWindowsPilot, windowsPilotEnvironment } from "../platforms/windows/desktop-pilot.mjs";

const root = path.resolve(import.meta.dirname, "..");
const platformRoot = "C:\\source";
const prefix = "CCODEX_WINDOWS_PILOT_";
const family = "OpenAI.Codex_2p2nqsd0c76g0";
const packageId = "OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0";
const executable = `C:\\Program Files\\WindowsApps\\${packageId}\\app\\ChatGPT.exe`;
const alias = `C:\\Local\\Microsoft\\WindowsApps\\${family}\\chatgpt-desktop.exe`;
const directory = "C:\\private\\run";
const shim = `${directory}\\mycodex-codex.exe`;
const nativeCli = path.win32.join(path.win32.dirname(executable), "resources", "codex.exe");
const home = "C:\\private\\gateway";
const connectionFile = `${directory}\\connection.json`;
const identity = { pid: 311, executable, aumid: `${family}!App`, lifetime: "windows:638000000000000067" };
const readyHost = { status: "activation-unvalidated", alias: { path: alias, packageLink: true }, nonElevated: true,
  package: { version: "26.1120.6357.0", fullName: packageId }, bundledCli: { path: nativeCli }, aumid: identity.aumid,
  executable, running: [], processState: "none-observed", observedBundledCliCount: 0 };
const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-win-pilot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function simulation() {
  const child = Object.assign(new EventEmitter(), { pid: identity.pid, exitCode: null, signalCode: null, unref() {} });
  const events = [];
  let childEnv, started = false, closes = 0;
  const received = [];
  const stop = () => { child.exitCode = 0; child.emit("exit", 0); };
  const args = {
    platform: "win32", arch: "x64", root: platformRoot, bindingsPath: path.win32,
    selection: { desktopApp: executable, home },
    inherited: { Codex_Home: "C:\\stock", Codex_App_Server_Force_Cli: "1", CCODEX_GATEWAY_CONNECTION: "old" },
    inspect: ({ shimPid }) => started ? { ...readyHost, processState: "matching-observed", running: [identity],
      shimLineage: shimPid ? [{ pid: 77, executable: shim, lifetime: "windows:638000000000000100" },
        { ...identity, lifetime: "windows:638000000000000060" }] : null } : readyHost,
    prepare: async options => { received.push(options); return { directory, connectionFile, close: async () => { closes++; } }; },
    report: event => { events.push(event); if (event.windowsPilot === "verified") queueMicrotask(stop); },
    start(image, argv, options) {
      assert.equal(image, alias);
      assert.deepEqual(argv, []);
      assert.equal(options.shell, false);
      assert.equal(options.windowsHide, false);
      childEnv = options.env;
      started = true;
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    build() {},
    compile: ({ shim: file }) => assert.equal(file, shim),
    read: (file, nonce) => { assert.equal(childEnv[prefix + "NONCE"], nonce); assert.equal(file, childEnv[prefix + "MARKER"]); return 77; },
    signals: new EventEmitter(),
  };
  return { args, child, events, received, get env() { return childEnv; }, get closes() { return closes; } };
}

test("pilot is explicit, config-bound and dispatched only for the Windows current host", async t => {
  const dir = tmp(t), config = path.join(dir, "pilot.json");
  fs.writeFileSync(config, JSON.stringify({ configVersion: 1, defaultInstance: "trial", instances: [
    { id: "trial", host: "current", mode: "app-server-gateway", desktopApp: dir, gateway: { engines: [], defaultEngine: null } },
  ] }));
  const argv = ["--config", config, "--activate", "--windows-pilot"];
  const selection = resolveDesktopMode({ arguments: argv, inherited: {} });
  assert.equal(selection.windowsPilot, true);
  for (const invalid of [argv.slice(2), argv.filter(value => value !== "--activate"), [...argv, "--", "--user-data-dir=bad"]]) {
    assert.throws(() => resolveDesktopMode({ arguments: invalid, inherited: { CCODEX_DESKTOP_CONFIG: config } }), /Windows pilot requires/);
  }
  await assert.rejects(launchDesktop({ selection, platform: "darwin", runWindowsPilot: () => assert.fail() }), /requires explicit/);
  const launch = await launchDesktop({ selection, platform: "win32", runWindowsPilot: ({ selection }) => selection.id });
  assert.equal(launch, "trial");
});

test("only the child environment gains the shim; stock home and cloud routing remain eligible", () => {
  const inherited = { Codex_Home: "C:\\stock", Path: "C:\\system", Codex_Cli_Path: "stale", Codex_App_Server_Force_Cli: "1",
    electron_run_as_node: "1", CCODEX_WINDOWS_PILOT_NONCE: "stale" };
  assert.deepEqual(windowsPilotEnvironment(inherited, { CODEX_CLI_PATH: shim }), {
    Codex_Home: inherited.Codex_Home, Path: inherited.Path, CODEX_CLI_PATH: shim,
  });
  assert.equal(inherited.Codex_Cli_Path, "stale");
  assert.throws(() => windowsPilotEnvironment({ codex_electron_user_data_path: "C:\\other" }, {}), /overrides/);
});

test("preflight refuses active, unknown, elevated or unverified package state without preparing resources", async () => {
  for (const changed of [{ processState: "matching-observed" }, { processState: "indeterminate" }, { nonElevated: false },
    { alias: { path: alias, packageLink: false } }, { status: "package-version-unverified" }, { observedBundledCliCount: 1 }]) {
    const f = simulation();
    await assert.rejects(runWindowsPilot({ ...f.args, inspect: () => ({ ...readyHost, ...changed }) }), { stage: "preflight" });
    assert.equal(f.received.length, 0);
  }
});

test("alias and process are rechecked immediately before activation", async () => {
  const f = simulation();
  let probes = 0;
  await assert.rejects(runWindowsPilot({ ...f.args, inspect: () => ++probes === 1 ? readyHost : { ...readyHost, processState: "matching-observed" },
    start: () => assert.fail("Activation raced an existing official app.") }), { stage: "activate" });
  assert.equal(f.closes, 1);
});

test("same-run native handshake ties new package PID and shim lineage to the gateway lifetime", async () => {
  const f = simulation();
  const outcome = await runWindowsPilot(f.args);
  assert.deepEqual(f.events.map(item => item.windowsPilot), ["preflight", "gateway", "shim-build", "activate",
    "host-identity", "shim-handshake", "ready", "verified"]);
  assert.deepEqual(outcome, { windowsPilot: "desktop-exited", nativeHandshake: true, rendererVerified: false });
  assert.equal(f.env.CODEX_CLI_PATH, shim);
  assert.equal(f.env.CCODEX_NATIVE_CLI, nativeCli);
  assert.equal(f.env.CCODEX_GATEWAY_CONNECTION, connectionFile);
  assert.equal(f.env.Codex_Home, "C:\\stock");
  assert.equal(f.env.Codex_App_Server_Force_Cli, undefined);
  assert.equal(f.received[0].nativeCli, nativeCli);
  assert.equal(f.closes, 1);
});

test("wrong alias PID, forged ancestry, missing handshake and compiler failure clean up only the owned gateway", async () => {
  const attempts = [
    [f => ({ inspect: options => ({ ...f.args.inspect(options), running: [] }), identityMs: 1, pause: () => sleep(2) }), "host-identity"],
    [f => ({ inspect: options => ({ ...f.args.inspect(options), ...(options.shimPid ? { shimLineage: [] } : {}) }) }), "shim-handshake"],
    [() => ({ read: () => null, handshakeMs: 1, pause: () => sleep(2) }), "shim-handshake"],
    [() => ({ compile: () => { throw new Error("compiler fixture"); } }), "shim-build"],
  ];
  for (const [override, stage] of attempts) {
    const f = simulation();
    await assert.rejects(runWindowsPilot({ ...f.args, ...override(f) }), { stage });
    assert.equal(f.closes, 1);
    assert.equal(f.child.exitCode, null);
    assert.ok(f.events.every(event => event.windowsPilot !== "verified"));
  }
});

test("a pending AppX identity is resampled on the same alias child PID", async () => {
  const f = simulation();
  let pending = true, lateSamples = 0;
  const result = await runWindowsPilot({ ...f.args, pause: async () => {},
    inspect(options) {
      const report = f.args.inspect(options);
      if (report.processState !== "matching-observed" || options.shimPid) return report;
      lateSamples++;
      if (!pending) return report;
      pending = false;
      return { ...report, running: [] };
    } });
  assert.equal(result.nativeHandshake, true);
  assert.equal(lateSamples, 2);
});

test("cancelling the foreground pilot leaves the verified Desktop lifetime alone", async () => {
  const f = simulation();
  const result = await runWindowsPilot({ ...f.args, report(event) {
    if (event.windowsPilot === "verified") f.args.signals.emit("SIGINT");
  } });
  assert.equal(result.windowsPilot, "stopped");
  assert.equal(f.child.exitCode, null);
  assert.equal(f.closes, 1);
});

const frontend = path.join(root, "platforms", "windows", "pilot-frontend.mjs");
const nativeFixture = path.join(import.meta.dirname, "fixtures", "native-app-server.mjs");
const testNonce = "0199915d-f171-4c99-8f89-39e1f00c14c3";
function frontendFixture(dir) {
  const marker = path.join(dir, "marker.json"), config = path.join(dir, "connection.json");
  fs.writeFileSync(config, JSON.stringify({ home: dir, endpoint: "not-used", token: testNonce, generation: "fixture" }), { mode: 0o600 });
  return { marker, env: { ...process.env, TEST_CCODEX_NATIVE_PROCESS: "test-only", CODEX_HOME: dir,
    CCODEX_NATIVE_CLI: process.execPath, CCODEX_GATEWAY_CONNECTION: config,
    [prefix + "MARKER"]: marker, [prefix + "NONCE"]: testNonce, CCODEX_ROUTER_DEPTH: "" } };
}

test("real routed stdio answers Desktop initialize before publishing a nonce-bound marker", { timeout: 12_000 }, async t => {
  const dir = tmp(t), { marker, env } = frontendFixture(dir);
  const child = spawn(process.execPath, [frontend, nativeFixture, "app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
  child.stdout.setEncoding("utf8");
  child.stderr.resume();
  const output = new Promise(resolve => child.stdout.once("data", resolve));
  child.stdin.write('{"id":0,"method":"initialize","params":{}}\n');
  assert.deepEqual(JSON.parse(await output), { id: 0, result: { userAgent: "native-fixture", codexHome: dir } });
  for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await sleep(20);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { nonce: testNonce, shimPid: process.pid });
  child.stdin.end();
  assert.equal(await closed, 0);
});

test("native utility passthrough preserves arguments, both streams and exit without a marker", t => {
  const dir = tmp(t), { marker, env } = frontendFixture(dir);
  const argv = [nativeFixture, "exec-server", 'a b', 'x"y', '雪', '', 'ends\\'];
  const result = spawnSync(process.execPath, [frontend, ...argv], { env, encoding: "utf8", input: "probe\n", timeout: 5000 });
  const value = JSON.parse(result.stdout);
  assert.equal(result.status, 7);
  assert.deepEqual(value.args, argv.slice(1));
  assert.equal(value.input, "probe\n");
  assert.equal(value.codeHome, dir);
  assert.equal(result.stderr, "native executor stderr\n");
  assert.equal(fs.existsSync(marker), false);
});

test("app-server startup without initialize cannot produce a positive marker", t => {
  const dir = tmp(t), { marker, env } = frontendFixture(dir);
  const result = spawnSync(process.execPath, [frontend, nativeFixture, "app-server"], {
    env, encoding: "utf8", input: "", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false);
});

test("Windows Framework64 shim round-trips stdin, stdout, stderr, argv and exit through a real PE", {
  skip: process.platform !== "win32" || process.arch !== "x64", timeout: 125_000,
}, async t => {
  const dir = tmp(t), exe = path.join(dir, "shim with spaces.exe"), { marker, env } = frontendFixture(dir);
  compileWindowsPilotShim({ root, directory: dir, shim: exe, inherited: process.env });
  const argv = [nativeFixture, "exec-server", 'a b', 'x"y', '雪', '', 'ends\\'];
  const shimEnv = { ...env, [prefix + "NODE"]: process.execPath, [prefix + "FRONTEND"]: frontend };
  const result = spawnSync(exe, argv, { env: shimEnv, encoding: "utf8", input: "probe\n", timeout: 5000, windowsHide: true });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).args, argv.slice(1));
  assert.equal(JSON.parse(result.stdout).input, "probe\n");
  assert.equal(result.stderr, "native executor stderr\n");
  assert.equal(fs.existsSync(marker), false);
  const child = spawn(exe, [nativeFixture, "app-server"], { env: shimEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(async () => { child.stdin.end(); if (child.exitCode === null) child.kill(); await closed; });
  child.stderr.resume();
  const output = new Promise(resolve => child.stdout.once("data", resolve));
  child.stdin.write('{"id":1,"method":"initialize","params":{}}\n');
  const reply = await Promise.race([output, sleep(5000, null)]);
  assert.ok(reply, "The native response must reach Desktop while its stdin remains open.");
  assert.equal(JSON.parse(reply).result.userAgent, "native-fixture");
  for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await sleep(20);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { nonce: testNonce, shimPid: child.pid });
  child.stdin.end();
  assert.equal(await closed, 0);
});
